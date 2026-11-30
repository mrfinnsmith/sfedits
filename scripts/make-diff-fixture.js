#!/usr/bin/env node

/**
 * Regenerates test/fixtures/diff-page.html, the saved Wikipedia diff page that
 * scripts/screenshot-check.js screenshots in CI (so CI never depends on live
 * Wikipedia, which rate limits GitHub runner IPs).
 *
 * Fetches one diff page and the two stylesheet bundles it references (3
 * requests), inlines the CSS, drops all scripts, and keeps only the diff table
 * inside a minimal Vector-style wrapper, so nothing external is ever fetched
 * when the fixture is loaded.
 *
 * Usage: node scripts/make-diff-fixture.js [output-file]
 * Needs Node 18+ (global fetch). Run by hand; not part of the bot image.
 */

const fs = require('fs')
const path = require('path')

const ORIGIN = 'https://en.wikipedia.org'
const NEW_REV = 1381077658
const OLD_REV = 1380002958
const DIFF_URL = `${ORIGIN}/w/index.php?diff=${NEW_REV}&oldid=${OLD_REV}`
const USER_AGENT = 'sfedits/1.0 (https://github.com/mrfinnsmith/sfedits; contact via GitHub issues)'
const OUT = process.argv[2] || path.join(__dirname, '..', 'test', 'fixtures', 'diff-page.html')

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } })
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`)
  return res.text()
}

function stylesheetUrls(html) {
  const urls = []
  const re = /<link rel="stylesheet" href="([^"]+)"/g
  let m
  while ((m = re.exec(html))) urls.push(ORIGIN + m[1].replace(/&amp;/g, '&'))
  return urls
}

// Keep the CSS self-contained: no @import, and every url() that is not a data URI becomes an empty one.
function neutralizeCss(css) {
  return css
    .replace(/@import[^;]*;/g, '')
    .replace(/url\(\s*(?!["']?data:)[^)]*\)/g, 'url("data:,")')
}

function extractDiffTable(html) {
  const start = html.indexOf('<table class="diff diff-type-table')
  const end = html.indexOf('</table>', start)
  if (start < 0 || end < 0) throw new Error('diff table not found')
  return html.slice(start, end + '</table>'.length)
}

async function main() {
  const page = await get(DIFF_URL)
  const css = []
  for (const url of stylesheetUrls(page)) css.push(neutralizeCss(await get(url)))

  const bodyClass = (page.match(/<body class="([^"]*)"/) || [])[1] || ''
  const table = extractDiffTable(page)

  const html = `<!DOCTYPE html>
<!--
  Test fixture: a saved English Wikipedia diff page, so the CI screenshot check
  does not depend on live Wikipedia.

  Source: ${DIFF_URL}
  Article: Mayor of San Francisco. Old revision ${OLD_REV}, new revision ${NEW_REV}.
  Text from Wikipedia, licensed CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/).
  Page history for attribution: https://en.wikipedia.org/w/index.php?title=Mayor_of_San_Francisco&action=history

  Produced by scripts/make-diff-fixture.js: fetches the diff page and its two
  load.php stylesheets, inlines the CSS (url() references removed), strips all
  scripts, and keeps only the diff table. Regenerate with:
    node scripts/make-diff-fixture.js
-->
<html class="client-nojs" lang="en" dir="ltr">
<head>
<meta charset="UTF-8">
<title>Mayor of San Francisco: Difference between revisions</title>
<style>
${css.join('\n')}
</style>
</head>
<body class="${bodyClass}">
<div class="mw-page-container"><div class="mw-page-container-inner"><div class="mw-content-container">
<main id="content" class="mw-body"><div id="bodyContent" class="vector-body"><div id="mw-content-text" class="mw-body-content">
${table}
</div></div></main>
</div></div></div>
</body>
</html>
`
  fs.writeFileSync(OUT, html)
  console.log(`Wrote ${OUT} (${Buffer.byteLength(html)} bytes)`)
}

main().catch(err => {
  console.error('FAIL: ' + (err && err.message ? err.message : err))
  process.exit(1)
})
