const https = require('https')

const USER_AGENT = 'sfedits-bot/1.0 (https://github.com/edsu/anon; Contact via GitHub issues)'

/**
 * Fetch a Wikipedia diff page. Rejects on a network error.
 * @param {string} diffUrl - Wikipedia diff URL
 * @param {object} [options]
 * @param {number} [options.timeoutMs] - Reject when the socket is idle this long.
 *   Off by default. The missed-edit checker sets it: one stalled connection
 *   would otherwise hold its lock and stop every later run.
 * @returns {Promise<{status: number, html: string}>}
 */
function fetchDiffPage(diffUrl, { timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const options = { headers: { 'User-Agent': USER_AGENT } }
    const req = https.get(diffUrl, options, (res) => {
      let html = ''
      res.on('data', (chunk) => html += chunk)
      res.on('end', () => resolve({ status: res.statusCode, html }))
      res.on('error', reject)
    }).on('error', reject)
    if (timeoutMs) {
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`diff page stalled for ${timeoutMs}ms`)))
    }
  })
}

/**
 * Fetch the raw HTML of a Wikipedia diff page.
 * Resolves to '' on any network error so callers can fail open
 * (treat "unknown" as "don't block").
 * @param {string} diffUrl - Wikipedia diff URL
 * @returns {Promise<string>} - Page HTML, or '' on error
 */
function fetchDiffHtml(diffUrl) {
  return fetchDiffPage(diffUrl).then(page => page.html, () => '')
}

/**
 * Normalize a Wikipedia page title for comparison.
 * Wikipedia treats spaces and underscores as equivalent in titles.
 * @param {string} name - Page title
 * @returns {string} - Normalized title
 */
function normalizePage(name) {
  return (name || '').replace(/_/g, ' ').trim()
}

/**
 * Extract the canonical page name from Wikipedia diff page HTML.
 * Reads `wgPageName` from the embedded mw.config block, which is the
 * authoritative prefixed title (e.g. "Wikipedia:Articles_for_deletion/Roza_Gough").
 * @param {string} html - Diff page HTML
 * @returns {string|null} - Page title with spaces, or null if not found
 */
function extractPageName(html) {
  if (!html) return null
  const m = html.match(/"wgPageName"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  if (!m) return null
  // The captured value is a JSON string body; decode escapes like \/ and \uXXXX.
  let name
  try {
    name = JSON.parse('"' + m[1] + '"')
  } catch (e) {
    name = m[1]
  }
  return normalizePage(name)
}

/**
 * Verify that a diff's HTML actually belongs to the expected page.
 * Guards against the IRC feed parser splicing a stale page title onto a
 * different edit's URL. Fails open: if the page can't be determined from
 * the HTML, returns match=true so a network/parse hiccup never suppresses
 * a legitimate post. Only a positively confirmed mismatch blocks.
 * @param {string} html - Diff page HTML
 * @param {string} expectedPage - The page name the bot believes was edited
 * @returns {{match: boolean, actualPage: string|null}}
 */
function verifyDiffPage(html, expectedPage) {
  const actualPage = extractPageName(html)
  if (!actualPage) {
    return { match: true, actualPage: null }
  }
  return { match: normalizePage(actualPage) === normalizePage(expectedPage), actualPage }
}

/**
 * Extract text content from Wikipedia diff HTML
 * @param {string} html - Diff page HTML
 * @returns {string} - Concatenated diff cell text
 */
function extractDiffText(html) {
  // Extract text from diff table cells
  const diffMatches = (html || '').match(/<td[^>]*class="[^"]*diff-[^"]*"[^>]*>(.*?)<\/td>/gs)

  if (!diffMatches) {
    return ''
  }

  let diffText = ''
  for (const match of diffMatches) {
    // Remove HTML tags and decode entities
    let text = match
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim()

    diffText += text + ' '
  }

  return diffText.trim()
}

module.exports = {
  fetchDiffPage,
  fetchDiffHtml,
  extractDiffText,
  normalizePage,
  extractPageName,
  verifyDiffPage
}
