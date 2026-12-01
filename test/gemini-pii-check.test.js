const assert = require('assert')
const nock = require('nock')

const API_BASE = 'https://generativelanguage.googleapis.com'
const { MODEL_PRIMARY: PRIMARY, MODEL_FALLBACK: FALLBACK } = require('../lib/gemini-pii-check')

function loadModule() {
  return require('../lib/gemini-pii-check')
}

function geminiReply(isPii) {
  return {
    candidates: [{ content: { parts: [{ text: JSON.stringify({ is_pii: isPii, reason: 'test' }) }] } }],
    usageMetadata: { promptTokenCount: 10, totalTokenCount: 20 }
  }
}

// nock cannot trigger Node's socket timeout, so we inject the exact error our
// timeout handler produces (an Error with isTimeout=true) to drive the branch.
function timeoutError() {
  const err = new Error('Gemini API request timed out')
  err.isTimeout = true
  return err
}

const ENTITIES = [{ type: 'US_DRIVER_LICENSE', score: 0.3, start: 0, end: 9 }]
const POST_TEXT = '123456789 edited a page'

describe('lib/gemini-pii-check - timeout fallback', () => {
  let originalKey

  beforeEach(() => {
    originalKey = process.env.GEMINI_API_KEY
    process.env.GEMINI_API_KEY = 'test-key'
    nock.disableNetConnect()
  })

  afterEach(() => {
    nock.cleanAll()
    nock.enableNetConnect()
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = originalKey
  })

  it('falls back when the primary model times out, returning the fallback verdict', async () => {
    nock(API_BASE).post(new RegExp(`/v1beta/models/${PRIMARY}:generateContent`)).replyWithError(timeoutError())
    const fallbackScope = nock(API_BASE).post(new RegExp(`/v1beta/models/${FALLBACK}:generateContent`))
      .reply(200, geminiReply(false))

    const { verifyPIIWithGemini } = loadModule()
    const verdict = await verifyPIIWithGemini(POST_TEXT, ENTITIES, 'Test Article')

    assert.strictEqual(verdict, 'false_positive')
    assert.ok(fallbackScope.isDone(), 'expected the fallback model to be called')
  })

  it('returns unavailable (blocks) when both models time out', async () => {
    nock(API_BASE).post(new RegExp(`/v1beta/models/${PRIMARY}:generateContent`)).replyWithError(timeoutError())
    nock(API_BASE).post(new RegExp(`/v1beta/models/${FALLBACK}:generateContent`)).replyWithError(timeoutError())

    const { verifyPIIWithGemini } = loadModule()
    const verdict = await verifyPIIWithGemini(POST_TEXT, ENTITIES, 'Test Article')

    assert.strictEqual(verdict, 'unavailable')
  })

  it('does not fall back on a non-timeout error (e.g. HTTP 400)', async () => {
    nock(API_BASE).post(new RegExp(`/v1beta/models/${PRIMARY}:generateContent`)).reply(400, { error: 'bad' })
    const fallbackScope = nock(API_BASE).post(new RegExp(`/v1beta/models/${FALLBACK}:generateContent`))
      .reply(200, geminiReply(false))

    const { verifyPIIWithGemini } = loadModule()
    const verdict = await verifyPIIWithGemini(POST_TEXT, ENTITIES, 'Test Article')

    assert.strictEqual(verdict, 'unavailable')
    assert.ok(!fallbackScope.isDone(), 'the fallback should not be called on a non-timeout error')
  })

  it('names current models and sends each a thinkingLevel, never thinkingBudget', async () => {
    let primaryBody, fallbackBody
    nock(API_BASE).post(new RegExp(`/v1beta/models/${PRIMARY}:generateContent`), body => { primaryBody = body; return true })
      .replyWithError(timeoutError())
    nock(API_BASE).post(new RegExp(`/v1beta/models/${FALLBACK}:generateContent`), body => { fallbackBody = body; return true })
      .reply(200, geminiReply(false))

    const { verifyPIIWithGemini } = loadModule()
    await verifyPIIWithGemini(POST_TEXT, ENTITIES, 'Test Article')

    assert.ok(!/2\.5/.test(PRIMARY) && !/2\.5/.test(FALLBACK), 'the 2.5 models were shut down on 2026-12-01')
    // Default thinking on the primary took 18-21s, past the 10s timeout.
    assert.deepStrictEqual(primaryBody.generationConfig.thinkingConfig, { thinkingLevel: 'low' })
    // The fallback 400s on thinkingBudget.
    assert.deepStrictEqual(fallbackBody.generationConfig.thinkingConfig, { thinkingLevel: 'minimal' })
  })

  it('does not call the fallback when the primary model responds in time', async () => {
    nock(API_BASE).post(new RegExp(`/v1beta/models/${PRIMARY}:generateContent`)).reply(200, geminiReply(true))
    const fallbackScope = nock(API_BASE).post(new RegExp(`/v1beta/models/${FALLBACK}:generateContent`))
      .reply(200, geminiReply(false))

    const { verifyPIIWithGemini } = loadModule()
    const verdict = await verifyPIIWithGemini(POST_TEXT, ENTITIES, 'Test Article')

    assert.strictEqual(verdict, 'confirmed')
    assert.ok(!fallbackScope.isDone(), 'the fallback should not be called when the primary succeeds')
  })
})
