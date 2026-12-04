// PII screening shared by the live bot and the backfill of unposted edits
// (sfedits#47).
//
// requestPresidioWithRetry is the bot's Presidio call: one retry, then it
// throws. page-watch.js catches that and lets the post through (fail open);
// screenDiff treats it as an error, so nothing is written.
//
// screenDiff has no side effects: no drafts, no DMs, no pii-blocks.log. Only
// two results count as safe: Presidio answered and found nothing, or Presidio
// found something and Gemini called it a false positive. Everything else is
// 'flagged' (Gemini confirmed PII) or 'error' (could not be screened), and is
// never written to the edit log.
const { fetchDiffPage, extractDiffText, extractPageName, normalizePage } = require('./diff-page')
const { verifyPIIWithGemini } = require('./gemini-pii-check')

const PRESIDIO_BASE = 'http://pii-service:5000'
const PRESIDIO_URL = `${PRESIDIO_BASE}/analyze`
const PRESIDIO_TIMEOUT_MS = 5000
const PRESIDIO_RETRY_DELAY_MS = 8000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// One Presidio request. Throws on a network error or a non-2xx response.
async function requestPresidio(text, blockedEntityTypes = null) {
  const body = { text }
  if (blockedEntityTypes) body.blocked_entity_types = blockedEntityTypes

  const response = await fetch(PRESIDIO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(PRESIDIO_TIMEOUT_MS)
  })
  if (!response.ok) throw new Error(`PII service returned ${response.status}`)
  return response.json()
}

// Two attempts. A timed-out first request still forces the service to page its
// model back in from swap (~12s measured), so the retry waits that out.
async function requestPresidioWithRetry(text, blockedEntityTypes = null, retryDelayMs = PRESIDIO_RETRY_DELAY_MS) {
  try {
    return await requestPresidio(text, blockedEntityTypes)
  } catch (error) {
    console.error('PII analysis error (attempt 1):', error.message)
    await sleep(retryDelayMs)
  }
  try {
    return await requestPresidio(text, blockedEntityTypes)
  } catch (error) {
    console.error('PII analysis error (attempt 2):', error.message)
    throw error
  }
}

function entityTypes(entities) {
  return [...new Set((entities || []).map(e => e.type))]
}

/**
 * Screen one diff page without side effects.
 * @param {object} args
 * @param {string} args.html - The diff page HTML
 * @param {string} args.page - The title the edit is believed to belong to
 * @param {string[]|null} args.blockedEntityTypes - From the account's pii_blocking config
 * @param {boolean} args.useGemini - false stops at 'needs_gemini' instead of calling Gemini
 * @param {string} [args.geminiLogFile] - Where the Gemini check log goes
 * @param {object} [args.deps] - Test seams: presidio, gemini, retryDelayMs
 * @returns {Promise<{verdict: 'safe'|'flagged'|'needs_gemini'|'error', reason: string, entities: string[]}>}
 */
async function screenDiff({ html, page, blockedEntityTypes = null, useGemini, geminiLogFile, deps = {} }) {
  const presidio = deps.presidio || requestPresidioWithRetry
  const gemini = deps.gemini || verifyPIIWithGemini

  // Unlike the live bot, an unreadable page name is not let through: the
  // backfill has time to retry, the bot does not.
  const actualPage = extractPageName(html)
  if (!actualPage) return { verdict: 'error', reason: 'page name not found in diff page', entities: [] }
  if (actualPage !== normalizePage(page)) {
    return { verdict: 'error', reason: `diff is for "${actualPage}"`, entities: [] }
  }

  const diffText = extractDiffText(html)
  if (!diffText) return { verdict: 'error', reason: 'no diff text', entities: [] }

  let result
  try {
    result = await presidio(diffText, blockedEntityTypes, deps.retryDelayMs)
  } catch (error) {
    return { verdict: 'error', reason: `PII service: ${error.message}`, entities: [] }
  }
  if (!result || typeof result.has_pii !== 'boolean') {
    return { verdict: 'error', reason: 'PII service gave no has_pii answer', entities: [] }
  }
  if (!result.has_pii) return { verdict: 'safe', reason: 'no PII found', entities: [] }

  const types = entityTypes(result.entities)
  if (!useGemini) return { verdict: 'needs_gemini', reason: 'Presidio flagged it', entities: types }

  const verdict = await gemini(diffText, result.entities, page, { logFile: geminiLogFile })
  if (verdict === 'false_positive') return { verdict: 'safe', reason: 'Gemini: false positive', entities: types }
  if (verdict === 'confirmed') return { verdict: 'flagged', reason: 'Gemini: PII confirmed', entities: types }
  return { verdict: 'error', reason: 'Gemini unavailable', entities: types }
}

// Fetch a diff page and screen it. Same result as screenDiff, plus diff_chars
// when the page was fetched. A failed fetch is an 'error'.
async function screenDiffUrl({ diffUrl, page, blockedEntityTypes = null, useGemini, geminiLogFile, deps = {} }) {
  const fetchPage = deps.fetchDiffPage || fetchDiffPage
  let diffPage
  try {
    diffPage = await fetchPage(diffUrl)
  } catch (err) {
    return { verdict: 'error', reason: `diff fetch: ${err.message}`, entities: [] }
  }
  if (diffPage.status !== 200) return { verdict: 'error', reason: `diff fetch: HTTP ${diffPage.status}`, entities: [] }
  const result = await screenDiff({ html: diffPage.html, page, blockedEntityTypes, useGemini, geminiLogFile, deps })
  return { ...result, diff_chars: extractDiffText(diffPage.html).length }
}

// True when pii-service answers its health check. Lets a caller tell "service
// down or unreachable" apart from "this diff could not be screened".
async function presidioHealthy(fetchFn = fetch) {
  try {
    const response = await fetchFn(`${PRESIDIO_BASE}/health`, { signal: AbortSignal.timeout(PRESIDIO_TIMEOUT_MS) })
    return Boolean(response && response.ok)
  } catch (error) {
    return false
  }
}

module.exports = {
  presidioHealthy,
  screenDiffUrl,
  requestPresidio,
  requestPresidioWithRetry,
  screenDiff
}
