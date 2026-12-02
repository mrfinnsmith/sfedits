// Records a published Wikipedia edit to the sfedits Supabase project, so the
// SF Daily Brief site can show what this bot has found.
// See https://github.com/mrfinnsmith/sfedits/issues/7
//
// Two properties matter more than anything else here:
//
// 1. This is called only after a successful post. The bot catches edits that
//    PII screening then refuses to publish; recording those would republish
//    the diff links the bot declined to post, somewhere more durable and more
//    indexable than a social post. Posted edits only.
//
// 2. It never throws. A database problem must never cost us a post. Every
//    failure path logs and returns.
//
// The credential is this project's secret key, which bypasses RLS. That is
// acceptable only because the project holds exactly one table and nothing
// else: its whole reach is this edit log.
//
// Every edit is recorded with the username exactly as Wikipedia gives it, the
// IP address when the username is one, and our anonymous flag (issue #24).
// The IP is stored, but the site's public key cannot read the ip column: the
// table grants SELECT to anon/authenticated on every column except ip
// (issue #22). Only the secret key used here can read it.

const { getCountryCode } = require('./geolocation')
const { langFromEditUrl } = require('./wiki-url')
const { isIpAddress, isAnonymous } = require('./editor-identity')

const REQUEST_TIMEOUT_MS = 5000

// on_conflict names diff_url as the arbiter. Without it PostgREST falls back to
// the primary key, the retry of an already-recorded edit collides on the unique
// index instead, and the call fails 409 rather than doing nothing. The bot
// posts to social first and records second, so retries are the normal case.
const ENDPOINT = '/rest/v1/wikipedia_edits?on_conflict=diff_url'

let warnedUnconfigured = false

function config() {
  const url = process.env.SUPABASE_URL
  const key = process.env.SUPABASE_SECRET_KEY
  if (!url || !key) return null
  return { url: url.replace(/\/+$/, ''), key }
}

// One row of the edit log, built the same way for the live bot and the backfill
// (sfedits#47), so the two can never disagree about who is anonymous or what
// country an IP resolves to. postedAt is an ISO string. postedToSocial is only
// sent when given: the live bot leaves it out and the column default (true)
// applies. Returns null when the diff URL carries no language code.
async function buildEditRow({ page, diffUrl, user, postedAt, postedToSocial }) {
  const lang = langFromEditUrl(diffUrl)
  if (!lang) return null

  // The same rule wiki-changes.js used to set edit.anonymous, applied to the
  // username here so the recorded flag always matches the recorded name.
  // Temporary accounts are anonymous but carry no IP: Wikipedia hides it.
  // getCountryCode returns null when the database is missing or the address
  // does not resolve, and a null country is fine: the edit still counts.
  const editor = user ?? null
  const ip = isIpAddress(editor) ? editor : null
  const row = {
    article_title: page,
    lang,
    diff_url: diffUrl,
    posted_at: postedAt,
    editor,
    ip,
    anonymous: isAnonymous(editor),
    editor_country: ip ? await getCountryCode(ip) : null
  }
  if (postedToSocial !== undefined) row.posted_to_social = postedToSocial
  return row
}

// One insert. Never throws: returns { ok, status, detail } so each caller
// decides what a failure means. A row already present (same diff_url) is
// ignored and counts as ok.
async function insertEditRow(row, cfg = config()) {
  if (!cfg) return { ok: false, status: null, detail: 'Supabase not configured' }
  try {
    const response = await fetch(`${cfg.url}${ENDPOINT}`, {
      method: 'POST',
      headers: {
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=ignore-duplicates,return=minimal'
      },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (response.ok) return { ok: true, status: response.status, detail: null }
    const detail = await response.text().catch(() => '')
    return { ok: false, status: response.status, detail: detail.slice(0, 200) }
  } catch (error) {
    return { ok: false, status: null, detail: error.message }
  }
}

const LIST_PAGE_SIZE = 1000

// Every diff_url in the table, for the backfill. Throws on any failure: a
// partial list would make already-recorded edits look missing. Pages with a
// Range header because PostgREST caps a response at 1000 rows.
async function listRecordedDiffUrls(cfg = config()) {
  if (!cfg) throw new Error('Supabase not configured (SUPABASE_URL, SUPABASE_SECRET_KEY)')
  const urls = []
  for (let from = 0; ; from += LIST_PAGE_SIZE) {
    const response = await fetch(`${cfg.url}/rest/v1/wikipedia_edits?select=diff_url&order=id`, {
      headers: {
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        Range: `${from}-${from + LIST_PAGE_SIZE - 1}`
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) throw new Error(`Supabase returned ${response.status} listing diff URLs`)
    const page = await response.json()
    urls.push(...page.map(row => row.diff_url))
    if (page.length < LIST_PAGE_SIZE) return urls
  }
}

async function recordEdit(edit) {
  const cfg = config()
  if (!cfg) {
    // Once per process, not once per post: an unconfigured bot still works,
    // it just records nothing, and it should say so exactly once.
    if (!warnedUnconfigured) {
      warnedUnconfigured = true
      console.error('⚠ Supabase not configured - edits will not be recorded')
    }
    return
  }

  try {
    // The IRC feed carries no timestamp, so posted_at is when we handled the
    // edit. Live IRC means it trails the real edit by seconds.
    const row = await buildEditRow({
      page: edit.page,
      diffUrl: edit.url,
      user: edit.user,
      postedAt: new Date().toISOString()
    })
    if (!row) {
      console.error('Skipping edit record, cannot derive language from:', edit.url)
      return
    }

    const result = await insertEditRow(row, cfg)
    if (!result.ok) {
      if (result.status) console.error(`Failed to record edit: Supabase returned ${result.status}`, result.detail)
      else console.error('Edit logging error:', result.detail)
      return
    }

    console.log('✓ Edit recorded')
  } catch (error) {
    console.error('Edit logging error:', error.message)
  }
}

module.exports = {
  config,
  buildEditRow,
  insertEditRow,
  listRecordedDiffUrls,
  recordEdit
}
