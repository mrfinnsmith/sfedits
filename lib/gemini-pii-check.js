const https = require('https')
const fs = require('fs')
const path = require('path')

// Models are named explicitly, each with its thinking level (sfedits#66).
// Google shut down gemini-2.5-pro and gemini-2.5-flash on 2026-12-01 and routes
// those names to newer models that broke the old requests: gemini-3.8-flash at
// its default (medium) thinking took 18-21s, past the timeout, and
// gemini-3.5-flash-lite rejects thinkingBudget with a 400. Measured 2026-12-01
// on a 9.4k-token diff: primary at 'low' 2.4s, fallback at 'minimal' 1.1s.
const MODEL_PRIMARY = 'gemini-3.8-flash'
const MODEL_FALLBACK = 'gemini-3.5-flash-lite'
const THINKING_LEVEL = { [MODEL_PRIMARY]: 'low', [MODEL_FALLBACK]: 'minimal' }
const API_BASE = 'generativelanguage.googleapis.com'

// Per-request timeout. On a timeout the check is retried once on the fallback.
const REQUEST_TIMEOUT_MS = 10000

const LOG_FILE = path.join(__dirname, '..', 'data', 'gemini-pii-checks.log')

const PROMPT_TEMPLATE = `You are a PII (personally identifiable information) reviewer for a bot that posts Wikipedia edit summaries to social media.

A PII detection system flagged the following post text as containing PII. Your job is to determine if this is a TRUE positive (real PII that should not be posted) or a FALSE positive (not actually PII).

Context: Wikipedia editors often have usernames that look like real names but are pseudonyms. IP addresses of anonymous editors are expected and acceptable. Article titles may contain names of public figures, which are not PII.

Post text:
"""
{POST_TEXT}
"""

Detected entities:
{ENTITIES}

Respond with ONLY a JSON object (no markdown, no code fences):
{"is_pii": true/false, "reason": "brief explanation"}`

// The generateContent request body for one of the two models.
function buildRequestBody(model, prompt) {
  const generationConfig = {
    temperature: 0,
    maxOutputTokens: 2048,
    thinkingConfig: { thinkingLevel: THINKING_LEVEL[model] }
  }
  return JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig })
}

/**
 * Verify Presidio's PII detection using Gemini.
 * Returns:
 *   'false_positive' - Gemini confidently says not real PII, safe to post
 *   'confirmed'      - Gemini confirms real PII, block the post
 *   'unavailable'    - Could not reach Gemini or parse response, fall back to blocking
 *
 * options.logFile sends the check log somewhere other than the bot's own log.
 * The backfill (sfedits#47) uses it: hundreds of entries in the shared file
 * would trim away the live bot's history.
 */
async function verifyPIIWithGemini(postText, entities, articleName, options = {}) {
  const logFile = options.logFile || LOG_FILE
  const logCheck = entry => writeCheckLog(entry, logFile)
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    logCheck({ status: 'unavailable', reason: 'GEMINI_API_KEY not set', postText, entities, articleName })
    return 'unavailable'
  }

  const entityDescriptions = entities.map(e => {
    const snippet = postText.substring(e.start, e.end)
    return `- Type: ${e.type}, Text: "${snippet}", Confidence: ${e.score}`
  }).join('\n')

  const prompt = PROMPT_TEMPLATE
    .replace('{POST_TEXT}', postText)
    .replace('{ENTITIES}', entityDescriptions)

  let model = MODEL_PRIMARY
  let rawResponse
  try {
    try {
      rawResponse = await generate(model, prompt, apiKey)
    } catch (error) {
      // On a timeout, retry this same check once on the faster fallback model
      // before giving up and blocking.
      if (!error.isTimeout) throw error
      console.log(`⚠ ${model} timed out, falling back to ${MODEL_FALLBACK}`)
      model = MODEL_FALLBACK
      rawResponse = await generate(model, prompt, apiKey)
    }
  } catch (error) {
    logCheck({ status: 'unavailable', reason: error.message, model, postText, entities, articleName })
    return 'unavailable'
  }

  try {
    const response = JSON.parse(rawResponse)
    const text = response.candidates?.[0]?.content?.parts?.[0]?.text
    const usage = response.usageMetadata || {}

    const tokenInfo = {
      promptTokenCount: usage.promptTokenCount || 0,
      totalTokenCount: usage.totalTokenCount || 0
    }

    if (!text) {
      logCheck({ status: 'unavailable', reason: 'empty response from Gemini', model, rawResponse, postText, entities, articleName, ...tokenInfo })
      return 'unavailable'
    }

    // Strip markdown code fences if present
    const cleaned = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim()
    const result = JSON.parse(cleaned)

    if (typeof result.is_pii !== 'boolean') {
      logCheck({ status: 'unavailable', reason: 'is_pii not a boolean', model, geminiResponse: text, postText, entities, articleName, ...tokenInfo })
      return 'unavailable'
    }

    const status = result.is_pii ? 'confirmed' : 'false_positive'
    logCheck({ status, model, reason: result.reason, postText, entities, articleName, geminiResponse: text, ...tokenInfo })
    return status
  } catch (error) {
    logCheck({ status: 'unavailable', reason: 'failed to parse response: ' + error.message, model, rawResponse, postText, entities, articleName })
    return 'unavailable'
  }
}

const MAX_LOG_BYTES = 1024 * 1024 // 1MB

function writeCheckLog(entry, file) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    ...entry
  }
  const level = entry.status === 'false_positive' ? '✓' : entry.status === 'confirmed' ? '🚫' : '⚠'
  console.log(`${level} Gemini PII check: ${entry.status} - ${entry.reason || 'no reason'}`)

  try {
    // Only the bot's own log is capped. A backfill's log is its review record
    // and must keep every check (it halved after ~80 checks when trimmed).
    if (file === LOG_FILE) trimLogIfNeeded(file)
    fs.appendFileSync(file, JSON.stringify(logEntry) + '\n')
  } catch (err) {
    console.error('Failed to write gemini PII log:', err.message)
  }
}

function trimLogIfNeeded(file) {
  try {
    const stat = fs.statSync(file)
    if (stat.size < MAX_LOG_BYTES) return

    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    // Keep the newest half
    const keep = lines.slice(Math.floor(lines.length / 2))
    fs.writeFileSync(file, keep.join('\n') + '\n')
  } catch (err) {
    if (err.code === 'ENOENT') return
    console.error('Failed to trim gemini PII log:', err.message)
  }
}

function generate(model, prompt, apiKey) {
  return makeRequest(`/v1beta/models/${model}:generateContent?key=${apiKey}`, buildRequestBody(model, prompt))
}

function makeRequest(reqPath, body) {
  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body)
    }

    const req = https.request({
      hostname: API_BASE,
      path: reqPath,
      method: 'POST',
      headers: headers
    }, (res) => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`Gemini API returned ${res.statusCode}: ${data}`))
          return
        }
        resolve(data)
      })
    })

    req.on('error', reject)
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      const err = new Error('Gemini API request timed out')
      err.isTimeout = true
      req.destroy(err)
    })
    req.write(body)
    req.end()
  })
}

module.exports = { verifyPIIWithGemini, MODEL_PRIMARY, MODEL_FALLBACK }
