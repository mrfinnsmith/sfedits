// Pure logic for finding watched-page revisions the bot never posted (sfedits#44).
// No network and no filesystem: scripts/missed-edits.js feeds it data and acts on the result.
const { buildDiffUrl } = require('./wiki-url')

const MIN_AGE_MS = 15 * 60e3 // IRC and the bot get this long to handle an edit before it counts as missed
const MIN_WINDOW_MS = 2 * 3600e3
const MAX_WINDOW_MS = 48 * 3600e3
const ALERTED_RETENTION_MS = 7 * 24 * 3600e3

const MAX_DETAIL_LENGTH = 120

const HANDLED_OUTCOMES = ['posted', 'pii_blocked']

// Revision fields to request so hidden revisions can be recognised (shared with
// the backfill of unposted edits, sfedits#47).
const REVISION_PROPS = 'ids|timestamp|user|sha1|size|comment|flags'
const HIDDEN_FLAGS = ['texthidden', 'sha1hidden', 'userhidden', 'commenthidden', 'suppressed']

// Adding missed edits to the edit log (sfedits#47 step 5). The backfill decided
// every edit up to its report of this time, so older edits are never screened
// again here: a second screening could disagree with the first.
const LOG_SINCE = '2026-12-02T14:08:49Z'
const MAX_LOG_ATTEMPTS = 3
const MAX_SCREENS_PER_RUN = 3 // pii-service has one worker, shared with the live bot

const LOG_STATUS = {
  PENDING: 'pending', // not decided yet
  TO_INSERT: 'to_insert', // decided, the insert has not succeeded yet
  INSERTED: 'inserted', // in the log as not posted
  INSERTED_POSTED: 'inserted_posted', // on Bluesky (Mastodon failed), in the log as posted
  FLAGGED: 'flagged', // Gemini confirmed PII
  HIDDEN: 'hidden', // Wikipedia hid it
  GONE: 'gone', // Wikipedia no longer has the revision
  GAVE_UP: 'gave_up', // screening failed MAX_LOG_ATTEMPTS times
  BEFORE_CUTOFF: 'before_cutoff' // the backfill already decided it
}

const REASON_TEXT = {
  wrong_page: 'diff belonged to another page',
  no_diff_text: 'diff text could not be extracted',
  screening_error: 'PII screening error',
  screenshot_failed: 'screenshot failed',
  post_failed: 'posting failed',
  never_handled: 'bot never handled it'
}

function outcomeKey(lang, revId) {
  return `${lang}:${revId}`
}

function computeWindowStart(now, state) {
  const st = state || {}
  let start = st.lastSuccessAt
    ? Math.min(now - MIN_WINDOW_MS, st.lastSuccessAt)
    : now - MIN_WINDOW_MS
  start = Math.max(start, now - MAX_WINDOW_MS)
  if (st.baselineAt) start = Math.max(start, st.baselineAt)
  return start
}

function indexOutcomes(outcomes) {
  const index = new Map()
  for (const line of outcomes || []) {
    const key = outcomeKey(line.lang, line.rev_id)
    const prev = index.get(key)
    const handled = HANDLED_OUTCOMES.includes(line.outcome) || (prev ? prev.handled : false)
    index.set(key, { handled, last: line })
  }
  return index
}

// A null revision (protection, move) has the same content as its parent. IRC only shows
// those as log entries, so the bot never sees them as edits.
function isDummyRevision(rev, parent) {
  if (!rev || !parent) return false
  return typeof rev.sha1 === 'string' && rev.sha1 !== '' && rev.sha1 === parent.sha1
}

// Hidden by Wikipedia: any revision-deletion flag set, or no sha1 at all
// (the text is hidden and the API left the field out).
function isHiddenRevision(rev) {
  if (!rev) return true
  if (HIDDEN_FLAGS.some(flag => rev[flag] === true)) return true
  return typeof rev.sha1 !== 'string' || rev.sha1 === ''
}

function toMissedEdit(rev, lang, title, entry) {
  const last = entry ? entry.last : null
  return {
    key: outcomeKey(lang, rev.revid),
    lang,
    page: title,
    rev_id: rev.revid,
    timestamp: rev.timestamp,
    diff_url: (last && last.diff_url) || buildDiffUrl(lang, rev.revid, rev.parentid),
    reason: last ? last.outcome : 'never_handled',
    detail: last && last.detail !== undefined ? last.detail : null
  }
}

function findMissedEdits({ lang, title, revisions, older, outcomeIndex, now, windowStart, known }) {
  const seen = known || {}
  const missed = []
  revisions.forEach((rev, i) => {
    const ts = Date.parse(rev.timestamp)
    if (!(ts >= windowStart && ts <= now - MIN_AGE_MS)) return
    const parent = i + 1 < revisions.length ? revisions[i + 1] : older
    if (isDummyRevision(rev, parent)) return
    const key = outcomeKey(lang, rev.revid)
    const entry = outcomeIndex.get(key)
    if (entry && entry.handled) return
    if (Object.prototype.hasOwnProperty.call(seen, key)) return
    missed.push(toMissedEdit(rev, lang, title, entry))
  })
  return missed
}

function cleanDetail(detail) {
  if (typeof detail !== 'string') return ''
  const text = detail.replace(/\s+/g, ' ').trim()
  return text.length > MAX_DETAIL_LENGTH ? text.slice(0, MAX_DETAIL_LENGTH - 3) + '...' : text
}

function entryText(edit) {
  const detail = cleanDetail(edit.detail)
  const reasonText = REASON_TEXT[edit.reason] || edit.reason
  return `\n\n${edit.page} (${edit.lang}): ${reasonText}${detail ? ': ' + detail : ''}\n${edit.diff_url}`
}

function footerText(k, where) {
  return `\n\n+${k} more. Full list: ${where} on the droplet.`
}

// Header, then as many entries as fit in maxLength, then a "+N more" footer.
function fitMessage(header, entries, maxLength, where) {
  const n = entries.length
  let body = header
  let added = 0
  for (let i = 0; i < n; i++) {
    const remaining = n - i - 1
    const candidate = body + entries[i]
    const total = candidate.length + (remaining > 0 ? footerText(remaining, where).length : 0)
    if (total > maxLength) break
    body = candidate
    added++
  }
  return added < n ? body + footerText(n - added, where) : body
}

function buildAlertMessage(missed, maxLength) {
  const n = missed.length
  const header = `sfedits: ${n} watched ${n === 1 ? 'edit' : 'edits'} not posted`
  return fitMessage(header, missed.map(entryText), maxLength, 'data/missed-edits.jsonl')
}

function logFailureText(edit) {
  const reason = cleanDetail(edit.log && edit.log.reason)
  return `\n\n${edit.page} (${edit.lang}): ${reason || 'screening failed'}\n${edit.diff_url}`
}

// Missed edits that could not be added to the edit log because screening kept failing.
function buildLogFailureMessage(edits, maxLength) {
  const n = edits.length
  const header = `sfedits: could not add ${n} missed ${n === 1 ? 'edit' : 'edits'} to the edit log. ` +
    `Screening failed ${MAX_LOG_ATTEMPTS} times.`
  return fitMessage(header, edits.map(logFailureText), maxLength, '/var/log/sfedits-missed-edits.log')
}

// Gives a state entry its edit-log status the first time it is seen. Entries
// from before this existed get one too.
function initLog(entry) {
  if (entry.log) return entry
  entry.log = Date.parse(entry.timestamp) > Date.parse(LOG_SINCE)
    ? { status: LOG_STATUS.PENDING, attempts: 0 }
    : { status: LOG_STATUS.BEFORE_CUTOFF }
  return entry
}

function pruneState(state, now) {
  const missed = {}
  for (const [key, entry] of Object.entries(state.missed || {})) {
    const expired = entry.alertedAt && now - entry.alertedAt > ALERTED_RETENTION_MS
    if (!expired) missed[key] = entry
  }
  return { ...state, missed }
}

module.exports = {
  REVISION_PROPS,
  HIDDEN_FLAGS,
  LOG_SINCE,
  MAX_LOG_ATTEMPTS,
  MAX_SCREENS_PER_RUN,
  LOG_STATUS,
  MIN_AGE_MS,
  MIN_WINDOW_MS,
  MAX_WINDOW_MS,
  ALERTED_RETENTION_MS,
  REASON_TEXT,
  outcomeKey,
  computeWindowStart,
  indexOutcomes,
  isDummyRevision,
  isHiddenRevision,
  findMissedEdits,
  buildAlertMessage,
  buildLogFailureMessage,
  initLog,
  pruneState
}
