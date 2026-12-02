#!/usr/bin/env node
// Backfill watched Wikipedia edits the bot never posted into the edit log
// (sfedits#47). Posts nothing to Bluesky or Mastodon and sends no DMs.
//
// Runs on the droplet in a throwaway container of the bot image, on the compose
// network so it reaches pii-service: see scripts/backfill-unposted.sh.
//
//   (no flags)       Dry run. Lists every revision to a watched title since the
//                    bot went live, leaves out what the table already has, and
//                    screens the rest with Presidio only. Writes the report.
//   --gemini         Same, and asks Gemini about edits Presidio flagged. Costs money.
//   --commit --limit N | --all
//                    Inserts rows the report marked for insert, newest first.
//                    Never re-screens: it writes exactly the rows in report.json.
//
// What is left out: anything the bot's screening refused at the time (PII
// alerts in the Bluesky DM history, pii_blocked outcomes), anything Wikipedia
// hid, anything Gemini confirms as PII, and anything that could not be screened
// (retried on the next run). Edits on the bot's Bluesky feed but missing from
// the table are inserted as posted, without screening: they are already public.
//
// Files, in data/backfill-unposted/: report.json (what --commit reads),
// report.md (for review), screening.json (screening results, so reruns skip
// finished work), committed.jsonl, gemini-checks.log.
const fs = require('fs')
const path = require('path')
const minimist = require('minimist')
const { getConfig } = require('../lib/config')
const { getLatestRevisions, listRevisions } = require('../lib/wikipedia-api')
const { readOutcomes, DEFAULT_OUTCOMES_PATH } = require('../lib/edit-outcomes')
const { config: supabaseConfig, buildEditRow, insertEditRow, listRecordedDiffUrls } = require('../lib/edit-log')
const { fetchAuthorFeed } = require('../lib/bluesky-feed')
const { fetchDiffPage, extractDiffText } = require('../lib/diff-page')
const { screenDiff } = require('../lib/pii-screen')
const { buildDiffUrl } = require('../lib/wiki-url')
const { appendJsonl, readJsonl } = require('../lib/jsonl-log')
const logic = require('../lib/backfill-unposted')

const { STATUS } = logic
const RVPROP = 'ids|timestamp|user|sha1|size|comment|flags'
const NO_TRIM_BYTES = 100 * 1024 * 1024

function outDir() {
  return process.env.BACKFILL_DIR || path.join(__dirname, '..', 'data', 'backfill-unposted')
}

function file(name) {
  return path.join(outDir(), name)
}

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file(name), 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return fallback
    throw err
  }
}

// tmp + rename so a crash never leaves a half-written file.
function writeFileAtomic(name, contents) {
  fs.mkdirSync(outDir(), { recursive: true })
  const target = file(name)
  const tmp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(tmp, contents)
  fs.renameSync(tmp, target)
}

function watchedTitles(pages) {
  return Object.keys(pages || {}).filter(title => pages[title] === true)
}

// What the table has, what the bot refused, and what it posted on Bluesky.
// Any failure here stops the run: a partial list could let a refused edit in.
async function loadSources(account, cfg) {
  const recordedUrls = await listRecordedDiffUrls(cfg)
  const recorded = logic.keysFromDiffUrls(recordedUrls)

  // Required here, not at the top: the DM client pulls in @atproto/api.
  const { listBlueskyDmMessages } = require('../lib/dm-alert')
  const dmBlocked = logic.blockedKeysFromDms(await listBlueskyDmMessages(account))
  const outcomeBlocked = logic.blockedKeysFromOutcomes(readOutcomes(process.env.EDIT_OUTCOMES_PATH || DEFAULT_OUTCOMES_PATH))
  const blocked = new Set([...dmBlocked, ...outcomeBlocked])

  const posted = logic.postedKeysFromFeed(await fetchAuthorFeed(account.bluesky.identifier))

  const counts = {
    table_rows: recordedUrls.length,
    table_rows_without_revision_id: recorded.unparsed.length,
    blocked_in_dms: dmBlocked.size,
    blocked_in_outcomes: outcomeBlocked.size,
    bluesky_posts: posted.size
  }
  console.log(`[backfill] sources ${JSON.stringify(counts)}`)
  return { recorded: recorded.keys, blocked, posted, counts }
}

async function collectWiki(lang, titles, sources, sinceMs, tally) {
  const entries = []
  const latest = await getLatestRevisions(lang, titles)
  for (const title of titles) {
    const rev = latest[title]
    if (!rev || !(Date.parse(rev.timestamp) >= sinceMs)) continue
    const { revisions, older } = await listRevisions(lang, title, { since: sinceMs, rvprop: RVPROP })
    revisions.forEach((r, i) => {
      const parent = i + 1 < revisions.length ? revisions[i + 1] : older
      const result = logic.classifyRevision({ lang, title, rev: r, parent, ...sources })
      if (result === 'skip_recorded') tally.already_recorded++
      else if (result === 'skip_null') tally.null_revisions++
      else entries.push(result)
    })
  }
  return entries
}

// One wiki failing must not hide the others; the report names the failures.
async function collectEntries(watchlist, sources, sinceMs) {
  const entries = []
  const failedWikis = []
  const tally = { already_recorded: 0, null_revisions: 0 }
  for (const lang of Object.keys(watchlist || {})) {
    const titles = watchedTitles(watchlist[lang])
    if (titles.length === 0) continue
    try {
      entries.push(...await collectWiki(lang, titles, sources, sinceMs, tally))
    } catch (err) {
      console.error(`[backfill] ${lang} listing failed: ${err.message}`)
      failedWikis.push(lang)
    }
  }
  return { entries, failedWikis, tally }
}

async function screenOne(entry, opts) {
  let page
  try {
    page = await fetchDiffPage(entry.diff_url)
  } catch (err) {
    return { verdict: 'error', reason: `diff fetch: ${err.message}`, entities: [] }
  }
  if (page.status !== 200) return { verdict: 'error', reason: `diff fetch: HTTP ${page.status}`, entities: [] }
  const result = await screenDiff({
    html: page.html,
    page: entry.page,
    blockedEntityTypes: opts.blockedEntityTypes,
    useGemini: opts.useGemini,
    geminiLogFile: file('gemini-checks.log')
  })
  return { ...result, diff_chars: extractDiffText(page.html).length }
}

// A cached safe or flagged verdict is final. needs_gemini is reused until a
// --gemini run. Errors are never cached, so they are retried.
function cachedVerdict(cache, key, useGemini) {
  const hit = cache[key]
  if (!hit) return null
  if (hit.verdict === 'needs_gemini' && useGemini) return null
  return hit
}

async function screenEntries(entries, opts) {
  const cache = readJson('screening.json', {})
  const toScreen = entries.filter(entry => entry.status === 'screen')
  let done = 0
  for (const entry of toScreen) {
    let result = cachedVerdict(cache, entry.key, opts.useGemini)
    if (!result) {
      result = await screenOne(entry, opts)
      if (result.verdict !== 'error') {
        cache[entry.key] = { ...result, at: new Date().toISOString() }
        writeFileAtomic('screening.json', JSON.stringify(cache, null, 1))
      }
    }
    entry.status = logic.statusForVerdict(result.verdict)
    entry.reason = result.reason
    entry.entities = result.entities
    if (result.diff_chars !== undefined) entry.diff_chars = result.diff_chars
    done++
    if (done % 25 === 0) console.log(`[backfill] screened ${done}/${toScreen.length}`)
  }
}

async function attachRows(entries) {
  for (const entry of entries) {
    if (!logic.INSERT_STATUSES.includes(entry.status)) continue
    const posted = entry.status === STATUS.INSERT_POSTED
    entry.row = await buildEditRow({
      page: entry.page,
      diffUrl: entry.diff_url,
      user: entry.user,
      postedAt: posted ? entry.posted_at : entry.timestamp,
      postedToSocial: posted
    })
  }
}

function pacific(iso) {
  return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' }) + ' PT'
}

const SECTIONS = [
  [STATUS.INSERT_POSTED, 'Insert as posted (on Bluesky, missing from the table)'],
  [STATUS.INSERT_UNPOSTED, 'Insert as not posted (screened safe)'],
  [STATUS.NEEDS_GEMINI, 'Waiting for Gemini (Presidio flagged them; not inserted)'],
  [STATUS.FLAGGED, 'Left out: Gemini confirmed PII'],
  [STATUS.BLOCKED_BEFORE, 'Left out: the bot refused them at the time'],
  [STATUS.HIDDEN, 'Left out: hidden on Wikipedia'],
  [STATUS.ERROR, 'Left out for now: could not be screened (retried next run)']
]

function entryLine(entry) {
  const who = entry.user || '(hidden)'
  const why = entry.entities && entry.entities.length ? `${entry.reason} [${entry.entities.join(', ')}]` : entry.reason
  return `- ${pacific(entry.timestamp)} · ${entry.lang} · ${entry.page} · ${who} · ${why} · ${entry.diff_url}`
}

function renderMarkdown(report) {
  const lines = [
    '# Backfill of unposted watched edits (sfedits#47)',
    '',
    `Generated ${pacific(report.generated_at)}. Edits since ${pacific(report.since)}. Gemini ${report.use_gemini ? 'used' : 'not used'}.`,
    '',
    `Already in the table: ${report.skipped.already_recorded}. Null revisions skipped: ${report.skipped.null_revisions}.`,
    `Wikis that failed to list: ${report.failed_wikis.length ? report.failed_wikis.join(', ') : 'none'}.`,
    '',
    '| Status | Count |',
    '|---|---|'
  ]
  for (const [status, title] of SECTIONS) lines.push(`| ${title} | ${report.counts[status]} |`)
  for (const [status, title] of SECTIONS) {
    const list = report.entries.filter(entry => entry.status === status)
    if (list.length === 0) continue
    lines.push('', `## ${title} (${list.length})`, '', ...list.map(entryLine))
  }
  return lines.join('\n') + '\n'
}

async function dryRun({ account, cfg, useGemini, sinceIso }) {
  const sinceMs = Date.parse(sinceIso)
  const sources = await loadSources(account, cfg)
  const { entries, failedWikis, tally } = await collectEntries(account.watchlist, sources, sinceMs)
  for (const entry of entries) entry.diff_url = buildDiffUrl(entry.lang, entry.rev_id, entry.parent_id)
  console.log(`[backfill] ${entries.length} revisions not in the table; screening`)

  const blockedEntityTypes = (account.pii_blocking && account.pii_blocking.blocked_entity_types) || null
  await screenEntries(entries, { useGemini, blockedEntityTypes })
  await attachRows(entries)

  entries.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
  const report = {
    generated_at: new Date().toISOString(),
    since: sinceIso,
    use_gemini: useGemini,
    failed_wikis: failedWikis,
    sources: sources.counts,
    skipped: tally,
    counts: logic.countByStatus(entries),
    entries
  }
  writeFileAtomic('report.json', JSON.stringify(report, null, 1))
  writeFileAtomic('report.md', renderMarkdown(report))
  console.log(`[backfill] counts ${JSON.stringify(report.counts)}`)
  console.log(`[backfill] report written to ${file('report.md')}`)
}

async function commit({ cfg, limit }) {
  const report = readJson('report.json', null)
  if (!report) throw new Error(`No report at ${file('report.json')}; run a dry run first`)
  const committed = new Set(readJsonl(file('committed.jsonl')).map(line => line.key))
  const entries = logic.rowsToCommit(report.entries, committed, limit)
  console.log(`[backfill] inserting ${entries.length} rows from the report of ${pacific(report.generated_at)}`)
  for (const entry of entries) {
    const result = await insertEditRow(entry.row, cfg)
    if (!result.ok) {
      throw new Error(`insert failed for ${entry.diff_url}: ${result.status || ''} ${result.detail}`)
    }
    appendJsonl(file('committed.jsonl'), { key: entry.key, diff_url: entry.diff_url, at: new Date().toISOString() }, NO_TRIM_BYTES)
    console.log(`[backfill] inserted ${entry.lang} ${entry.page} ${entry.diff_url}`)
  }
  console.log(`[backfill] done, ${entries.length} inserted`)
}

function parseArgs(argv) {
  const args = minimist(argv, { boolean: ['gemini', 'commit', 'all'], string: ['limit', 'since'] })
  const limit = args.limit === undefined ? undefined : parseInt(args.limit, 10)
  if (args.commit && !args.all && !(limit > 0)) throw new Error('--commit needs --limit N or --all')
  if (args.commit && args.gemini) throw new Error('--commit never screens; run --gemini as its own dry run')
  return {
    commit: args.commit,
    useGemini: args.gemini,
    limit: args.all ? undefined : limit,
    sinceIso: args.since || logic.BACKFILL_SINCE
  }
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv)
  const cfg = supabaseConfig()
  if (!cfg) throw new Error('SUPABASE_URL and SUPABASE_SECRET_KEY must be set')
  if (opts.commit) return commit({ cfg, limit: opts.limit })
  const config = getConfig(process.env.CONFIG_PATH || './config.json', null, { silent: true })
  return dryRun({ account: config.accounts[0], cfg, useGemini: opts.useGemini, sinceIso: opts.sinceIso })
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    err => {
      console.error(`[backfill] failed: ${err.stack || err.message}`)
      process.exit(1)
    }
  )
}

module.exports = { parseArgs, cachedVerdict, renderMarkdown, main }
