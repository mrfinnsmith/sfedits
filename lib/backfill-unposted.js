// Pure logic for backfilling watched edits the bot never posted (sfedits#47).
// No network and no filesystem: scripts/backfill-unposted.js feeds it data.
const { langFromEditUrl, revisionIdFromDiffUrl } = require('./wiki-url')
const { outcomeKey, isDummyRevision } = require('./missed-edits')

// The bot went live Sep 29 2025, Pacific. Midnight PDT is 07:00 UTC.
const BACKFILL_SINCE = '2025-09-29T07:00:00Z'

const HIDDEN_FLAGS = ['texthidden', 'sha1hidden', 'userhidden', 'commenthidden', 'suppressed']

// Statuses an entry in the report can have.
const STATUS = {
  INSERT_POSTED: 'insert_posted', // on the bot's Bluesky feed but missing from the table
  INSERT_UNPOSTED: 'insert_unposted', // never posted, screened safe
  NEEDS_GEMINI: 'needs_gemini', // Presidio flagged it; Gemini not asked yet
  FLAGGED: 'flagged', // Gemini confirmed PII
  BLOCKED_BEFORE: 'blocked_before', // the bot's screening refused it at the time
  HIDDEN: 'hidden', // Wikipedia hid its text, comment or user
  ERROR: 'error' // could not be screened; retried on the next run
}

const INSERT_STATUSES = [STATUS.INSERT_POSTED, STATUS.INSERT_UNPOSTED]

// Hidden by Wikipedia: any revision-deletion flag set, or no sha1 at all
// (the text is hidden and the API left the field out).
function isHiddenRevision(rev) {
  if (!rev) return true
  if (HIDDEN_FLAGS.some(flag => rev[flag] === true)) return true
  return typeof rev.sha1 !== 'string' || rev.sha1 === ''
}

// "lang:revid" for a diff URL, or null when either part cannot be read.
function keyFromDiffUrl(url) {
  const lang = langFromEditUrl(url)
  const revId = revisionIdFromDiffUrl(url)
  return lang && revId ? outcomeKey(lang, revId) : null
}

function keysFromDiffUrls(urls) {
  const keys = new Set()
  const unparsed = []
  for (const url of urls) {
    const key = keyFromDiffUrl(url)
    if (key) keys.add(key)
    else unparsed.push(url)
  }
  return { keys, unparsed }
}

const WIKI_URL = /https?:\/\/[a-z-]+\.wikipedia\.org\/\S+/g

function wikipediaUrlsIn(text) {
  return typeof text === 'string' ? text.match(WIKI_URL) || [] : []
}

// Every PII alert the bot sent starts "PII: " and carries the diff URL of the
// edit it refused to post. Other DMs in the same conversation (missed-edit
// alerts) also carry diff URLs, so only "PII:" messages count.
function blockedKeysFromDms(messages) {
  const keys = new Set()
  for (const message of messages || []) {
    if (typeof message.text !== 'string' || !message.text.startsWith('PII:')) continue
    for (const url of wikipediaUrlsIn(message.text)) {
      const key = keyFromDiffUrl(url)
      if (key) keys.add(key)
    }
  }
  return keys
}

function blockedKeysFromOutcomes(outcomes) {
  const keys = new Set()
  for (const line of outcomes || []) {
    if (line.outcome === 'pii_blocked' && line.lang && line.rev_id) keys.add(outcomeKey(line.lang, line.rev_id))
  }
  return keys
}

function feedPostUrls(record) {
  const urls = wikipediaUrlsIn(record.text)
  for (const facet of record.facets || []) {
    for (const feature of facet.features || []) {
      if (typeof feature.uri === 'string') urls.push(feature.uri)
    }
  }
  return urls
}

// Map of "lang:revid" -> earliest Bluesky post time, from getAuthorFeed items.
// Reposts are skipped: only the bot's own posts count.
function postedKeysFromFeed(feedItems) {
  const posted = new Map()
  for (const item of feedItems || []) {
    if (item.reason) continue
    const record = item.post && item.post.record
    if (!record) continue
    for (const url of feedPostUrls(record)) {
      const key = keyFromDiffUrl(url)
      if (!key) continue
      const prev = posted.get(key)
      if (!prev || Date.parse(record.createdAt) < Date.parse(prev)) posted.set(key, record.createdAt)
    }
  }
  return posted
}

/**
 * Decide what to do with one revision before any screening.
 * Returns 'skip_recorded', 'skip_null' (no entry in the report), or an entry
 * whose status is HIDDEN, BLOCKED_BEFORE, INSERT_POSTED, or 'screen'.
 */
function classifyRevision({ lang, title, rev, parent, recorded, blocked, posted }) {
  const key = outcomeKey(lang, rev.revid)
  if (recorded.has(key)) return 'skip_recorded'
  if (isDummyRevision(rev, parent)) return 'skip_null'
  const entry = {
    key,
    lang,
    page: title,
    rev_id: rev.revid,
    parent_id: rev.parentid || null,
    timestamp: rev.timestamp,
    user: rev.user === undefined ? null : rev.user
  }
  if (isHiddenRevision(rev)) return { ...entry, status: STATUS.HIDDEN, reason: 'hidden on Wikipedia' }
  if (blocked.has(key)) return { ...entry, status: STATUS.BLOCKED_BEFORE, reason: 'bot PII screening refused it' }
  if (posted.has(key)) {
    return { ...entry, status: STATUS.INSERT_POSTED, reason: 'on Bluesky, missing from the table', posted_at: posted.get(key) }
  }
  return { ...entry, status: 'screen' }
}

// A screening verdict from lib/pii-screen.js as a report status.
function statusForVerdict(verdict) {
  if (verdict === 'safe') return STATUS.INSERT_UNPOSTED
  if (verdict === 'flagged') return STATUS.FLAGGED
  if (verdict === 'needs_gemini') return STATUS.NEEDS_GEMINI
  return STATUS.ERROR
}

function countByStatus(entries) {
  const counts = {}
  for (const status of Object.values(STATUS)) counts[status] = 0
  for (const entry of entries) counts[entry.status] = (counts[entry.status] || 0) + 1
  return counts
}

// Entries --commit may insert, newest first (the site lists newest first, so a
// small first batch is easy to find there), leaving out ones already committed.
function rowsToCommit(entries, committedKeys, limit) {
  const rows = entries
    .filter(entry => INSERT_STATUSES.includes(entry.status) && entry.row && !committedKeys.has(entry.key))
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
  return Number.isFinite(limit) ? rows.slice(0, limit) : rows
}

module.exports = {
  BACKFILL_SINCE,
  STATUS,
  INSERT_STATUSES,
  isHiddenRevision,
  keyFromDiffUrl,
  keysFromDiffUrls,
  blockedKeysFromDms,
  blockedKeysFromOutcomes,
  postedKeysFromFeed,
  classifyRevision,
  statusForVerdict,
  countByStatus,
  rowsToCommit
}
