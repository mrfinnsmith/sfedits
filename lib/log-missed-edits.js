// Adds watched edits the bot never posted to the edit log (sfedits#47 step 5).
// scripts/missed-edits.js calls this every run with the entries in its state.
//
// Same rules as the backfill (scripts/backfill-unposted.js):
// - Edits the bot blocked for PII never reach here: they are not "missed".
// - Hidden or deleted revisions stay out.
// - The diff is screened with Presidio, then Gemini. Only a safe verdict is
//   inserted, as not posted. Gemini-confirmed PII stays out.
// - An edit that could not be screened is retried on later runs, and after
//   MAX_LOG_ATTEMPTS failures it stays out and the caller DMs about it.
// - A post_failed edit that is on the bot's Bluesky feed (Mastodon failed,
//   sfedits#56) is inserted as posted, unscreened: it is already public.
//
// pii-service has one worker, shared with the live bot, which posts unscreened
// when Presidio does not answer. So at most MAX_SCREENS_PER_RUN diffs are
// screened per run, one at a time, and none when the service is down (that
// does not count as an attempt).
//
// Never throws for one edit's problem. Returns { problems } for things that
// need a human (missing config, failed inserts); screening errors are normal.
const { getRevision } = require('./wikipedia-api')
const { screenDiffUrl, presidioHealthy } = require('./pii-screen')
const { config: supabaseConfig, buildEditRow, insertEditRow } = require('./edit-log')
const { fetchRecentFeed } = require('./bluesky-feed')
const { postedKeysFromFeed } = require('./backfill-unposted')
const { buildDiffUrl } = require('./wiki-url')
const { fetchDiffPage } = require('./diff-page')
const missedEdits = require('./missed-edits')

const { LOG_STATUS, MAX_LOG_ATTEMPTS, MAX_SCREENS_PER_RUN, REVISION_PROPS } = missedEdits

// The same limit the Wikipedia API client uses (lib/wikipedia-api.js).
const DIFF_FETCH_STALL_MS = 30000
const fetchDiffPageWithStallLimit = url => fetchDiffPage(url, { timeoutMs: DIFF_FETCH_STALL_MS })

function setStatus(entry, status, reason, now) {
  entry.log = { ...entry.log, status, reason: reason || null, at: new Date(now).toISOString() }
  console.log(`[missed-edits] edit log: ${entry.key} ${entry.page} -> ${status}${reason ? ` (${reason})` : ''}`)
}

async function insert(entry, ctx) {
  const result = await ctx.insertEditRow(entry.log.row, ctx.cfg)
  if (!result.ok) {
    ctx.problems.push(`edit log insert failed for ${entry.key}: ${result.status || ''} ${result.detail}`.trim())
    return
  }
  const status = entry.log.row.posted_to_social === true ? LOG_STATUS.INSERTED_POSTED : LOG_STATUS.INSERTED
  delete entry.log.row
  setStatus(entry, status, entry.log.reason, ctx.now)
}

async function decideRow(entry, rev, fields, reason, ctx) {
  const row = await ctx.buildEditRow({ page: entry.page, user: rev.user, ...fields })
  if (!row) throw new Error(`no row could be built for ${fields.diffUrl}`)
  entry.log.row = row
  setStatus(entry, LOG_STATUS.TO_INSERT, reason, ctx.now)
  await insert(entry, ctx)
}

// The bot's 100 most recent Bluesky posts cover days of posting, and a missed
// edit is at most 48 hours old. null when the feed cannot be read this run.
async function loadPostedOnBluesky(account, ctx) {
  try {
    return postedKeysFromFeed(await ctx.fetchRecentFeed(account.bluesky.identifier))
  } catch (err) {
    console.error(`[missed-edits] edit log: Bluesky feed not read, post_failed edits wait: ${err.message}`)
    return null
  }
}

async function screen(entry, rev, diffUrl, ctx) {
  const result = await ctx.screenDiffUrl({
    diffUrl,
    page: entry.page,
    blockedEntityTypes: ctx.blockedEntityTypes,
    useGemini: true,
    geminiLogFile: ctx.geminiLogFile,
    deps: { fetchDiffPage: fetchDiffPageWithStallLimit }
  })
  if (result.verdict === 'safe') {
    return decideRow(entry, rev, { diffUrl, postedAt: rev.timestamp, postedToSocial: false }, result.reason, ctx)
  }
  if (result.verdict === 'flagged') return setStatus(entry, LOG_STATUS.FLAGGED, result.reason, ctx.now)
  entry.log.attempts = (entry.log.attempts || 0) + 1
  if (entry.log.attempts >= MAX_LOG_ATTEMPTS) return setStatus(entry, LOG_STATUS.GAVE_UP, result.reason, ctx.now)
  entry.log.reason = result.reason
  console.log(`[missed-edits] edit log: ${entry.key} screening failed (attempt ${entry.log.attempts}): ${result.reason}`)
}

async function decide(entry, ctx) {
  let rev
  try {
    rev = await ctx.getRevision(entry.lang, entry.rev_id, { rvprop: REVISION_PROPS })
  } catch (err) {
    console.error(`[missed-edits] edit log: ${entry.key} revision lookup failed, retrying next run: ${err.message}`)
    return
  }
  if (!rev) return setStatus(entry, LOG_STATUS.GONE, 'revision no longer on Wikipedia', ctx.now)
  if (missedEdits.isHiddenRevision(rev)) return setStatus(entry, LOG_STATUS.HIDDEN, 'hidden on Wikipedia', ctx.now)
  const diffUrl = buildDiffUrl(entry.lang, rev.revid, rev.parentid)

  if (entry.reason === 'post_failed') {
    if (!ctx.postedOnBluesky) return
    const postedAt = ctx.postedOnBluesky.get(entry.key)
    if (postedAt) return decideRow(entry, rev, { diffUrl, postedAt, postedToSocial: true }, 'on Bluesky, Mastodon failed', ctx)
  }

  if (!ctx.presidioUp || ctx.screens >= MAX_SCREENS_PER_RUN) return
  ctx.screens++
  await screen(entry, rev, diffUrl, ctx)
}

function missingConfig(env, cfg) {
  const missing = []
  if (!cfg) missing.push('SUPABASE_URL/SUPABASE_SECRET_KEY')
  if (!env.GEMINI_API_KEY) missing.push('GEMINI_API_KEY')
  return missing
}

async function logMissedEdits({ entries, account, now = Date.now(), geminiLogFile, env = process.env, deps = {} }) {
  const problems = []
  const todo = entries
    .filter(e => e.log && (e.log.status === LOG_STATUS.PENDING || e.log.status === LOG_STATUS.TO_INSERT))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
  if (todo.length === 0) return { problems }

  const cfg = (deps.supabaseConfig || supabaseConfig)()
  const missing = missingConfig(env, cfg)
  if (missing.length > 0) return { problems: [`edit log not configured: ${missing.join(', ')} not set`] }

  const ctx = {
    cfg,
    now,
    problems,
    geminiLogFile,
    blockedEntityTypes: (account.pii_blocking && account.pii_blocking.blocked_entity_types) || null,
    screens: 0,
    getRevision: deps.getRevision || getRevision,
    screenDiffUrl: deps.screenDiffUrl || screenDiffUrl,
    buildEditRow: deps.buildEditRow || buildEditRow,
    insertEditRow: deps.insertEditRow || insertEditRow,
    fetchRecentFeed: deps.fetchRecentFeed || fetchRecentFeed
  }

  // An insert that failed on an earlier run is retried without deciding again.
  for (const entry of todo.filter(e => e.log.status === LOG_STATUS.TO_INSERT)) await insert(entry, ctx)

  const pending = todo.filter(e => e.log.status === LOG_STATUS.PENDING)
  if (pending.length === 0) return { problems }
  ctx.postedOnBluesky = pending.some(e => e.reason === 'post_failed') ? await loadPostedOnBluesky(account, ctx) : null
  ctx.presidioUp = await (deps.presidioHealthy || presidioHealthy)()
  if (!ctx.presidioUp) console.log('[missed-edits] edit log: pii-service not reachable, screening waits for a later run')

  for (const entry of pending) {
    try {
      await decide(entry, ctx)
    } catch (err) {
      problems.push(`edit log: ${entry.key} failed: ${err.message}`)
    }
  }
  return { problems }
}

module.exports = { logMissedEdits }
