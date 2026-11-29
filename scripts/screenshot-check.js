#!/usr/bin/env node

/**
 * Smoke test for the screenshot path: takes a screenshot through
 * lib/screenshot.js and checks the result is a PNG.
 *
 * With no argument it is hermetic: it serves the saved diff page
 * test/fixtures/diff-page.html from a local HTTP server on 127.0.0.1 and
 * screenshots that, so it never touches Wikipedia (whose rate limits on GitHub
 * runner IPs made the live check fail at random). With a URL argument it
 * screenshots that live page instead.
 *
 * Runs inside the bot and admin Docker images (the chrome-test workflow
 * bind-mounts it and test/fixtures into /opt/sfedits), so lib/ and the fixture
 * directory are resolved from the working directory first, with the repo
 * layout as a fallback.
 *
 * Usage: node scripts/screenshot-check.js [diff-url]
 * Exit 0 only if a non-empty PNG was produced.
 */

const fs = require('fs')
const http = require('http')
const path = require('path')

const FIXTURE_NAME = 'diff-page.html'
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function findInRepo(...parts) {
  const candidates = [
    path.join(process.cwd(), ...parts),
    path.join(__dirname, '..', ...parts)
  ]
  const found = candidates.find(p => fs.existsSync(p))
  if (!found) throw new Error(parts.join('/') + ' not found in: ' + candidates.join(', '))
  return found
}

function loadTakeScreenshot() {
  return require(findInRepo('lib', 'screenshot.js')).takeScreenshot
}

// Serve the fixture directory on a random local port; resolves { server, url }.
function startFixtureServer() {
  const dir = findInRepo('test', 'fixtures')
  findInRepo('test', 'fixtures', FIXTURE_NAME)
  const server = http.createServer((req, res) => {
    const name = path.basename(decodeURIComponent(req.url.split('?')[0]))
    const file = path.join(dir, name)
    if (!name || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' })
    fs.createReadStream(file).pipe(res)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: 'http://127.0.0.1:' + server.address().port + '/' + FIXTURE_NAME })
    })
  })
}

function checkPng(file) {
  if (!fs.existsSync(file)) return 'returned path does not exist: ' + file
  const buf = fs.readFileSync(file)
  if (buf.length === 0) return 'file is empty'
  if (buf.length < PNG_MAGIC.length || !buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return 'file is not a PNG (bad magic bytes)'
  }
  return null
}

async function main() {
  const takeScreenshot = loadTakeScreenshot()
  const fixture = process.argv[2] ? null : await startFixtureServer()
  const url = process.argv[2] || fixture.url
  console.log('Screenshotting ' + url)

  try {
    const file = await takeScreenshot(url)
    if (!file) throw new Error('takeScreenshot returned no file')

    try {
      const problem = checkPng(file)
      if (problem) throw new Error(problem)
      console.log('OK: ' + fs.statSync(file).size + ' byte PNG')
    } finally {
      if (fs.existsSync(file)) fs.unlinkSync(file)
    }
  } finally {
    if (fixture) fixture.server.close()
  }
}

main().catch(err => {
  console.error('FAIL: ' + (err && err.message ? err.message : err))
  process.exit(1)
})
