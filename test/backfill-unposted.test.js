const { describe, it, beforeEach, afterEach } = require('mocha')
const { assert } = require('chai')
const proxyquire = require('proxyquire')
const logic = require('../lib/backfill-unposted')
const { screenDiff } = require('../lib/pii-screen')
const { parseArgs } = require('../scripts/backfill-unposted')

const { STATUS } = logic

function diffHtml(page, cells = ['<td class="diff-addedline">Added text</td>']) {
  return `<script>RLCONF={"wgPageName":"${page.replace(/ /g, '_')}"};</script><table>${cells.join('')}</table>`
}

describe('backfill-unposted', function() {
  describe('isHiddenRevision', function() {
    const visible = { revid: 1, sha1: 'abc', user: 'A', comment: 'c' }

    it('keeps a normal revision', function() {
      assert.isFalse(logic.isHiddenRevision(visible))
    })

    for (const flag of ['texthidden', 'sha1hidden', 'userhidden', 'commenthidden', 'suppressed']) {
      it(`hides a revision with ${flag}`, function() {
        assert.isTrue(logic.isHiddenRevision({ ...visible, [flag]: true }))
      })
    }

    it('hides a revision with no sha1', function() {
      const { sha1, ...noSha } = visible
      assert.isTrue(logic.isHiddenRevision(noSha))
      assert.isTrue(logic.isHiddenRevision({ ...visible, sha1: '' }))
    })
  })

  describe('keyFromDiffUrl', function() {
    it('reads the IRC form, with or without rcid', function() {
      assert.equal(logic.keyFromDiffUrl('https://en.wikipedia.org/w/index.php?diff=123&oldid=122'), 'en:123')
      assert.equal(logic.keyFromDiffUrl('https://zh.wikipedia.org/w/index.php?diff=95256082&oldid=95108068&rcid=204873229'), 'zh:95256082')
    })

    it('reads a page creation and a Special:Diff path', function() {
      assert.equal(logic.keyFromDiffUrl('https://fr.wikipedia.org/w/index.php?oldid=55'), 'fr:55')
      assert.equal(logic.keyFromDiffUrl('https://en.wikipedia.org/wiki/Special:Diff/10/11'), 'en:11')
    })

    it('returns null when there is no revision id', function() {
      assert.isNull(logic.keyFromDiffUrl('https://en.wikipedia.org/wiki/Main_Page'))
      assert.isNull(logic.keyFromDiffUrl('not a url'))
    })

    it('keysFromDiffUrls collects the unparsed ones', function() {
      const { keys, unparsed } = logic.keysFromDiffUrls([
        'https://en.wikipedia.org/w/index.php?diff=1&oldid=0',
        'https://en.wikipedia.org/wiki/Nope'
      ])
      assert.deepEqual([...keys], ['en:1'])
      assert.deepEqual(unparsed, ['https://en.wikipedia.org/wiki/Nope'])
    })
  })

  describe('blocked edits', function() {
    it('takes diff URLs from PII alerts only', function() {
      const keys = logic.blockedKeysFromDms([
        { text: 'PII: Ed Lee Wikipedia article edited by X https://it.wikipedia.org/w/index.php?diff=153036201&oldid=1' },
        { text: 'sfedits: 1 watched edit not posted\n\nFoo (en): posting failed\nhttps://en.wikipedia.org/w/index.php?diff=9&oldid=8' },
        { $type: 'deleted message' }
      ])
      assert.deepEqual([...keys], ['it:153036201'])
    })

    it('takes pii_blocked outcomes only', function() {
      const keys = logic.blockedKeysFromOutcomes([
        { lang: 'en', rev_id: 5, outcome: 'pii_blocked' },
        { lang: 'en', rev_id: 6, outcome: 'post_failed' }
      ])
      assert.deepEqual([...keys], ['en:5'])
    })
  })

  describe('postedKeysFromFeed', function() {
    const post = (text, createdAt, extra = {}) => ({ post: { record: { text, createdAt, ...extra } } })

    it('maps each revision to its earliest post time and skips reposts', function() {
      const url = 'https://en.wikipedia.org/w/index.php?diff=1383292064&oldid=1'
      const posted = logic.postedKeysFromFeed([
        post(`Bilal Mahmood Wikipedia article edited by X ${url}`, '2026-11-02T00:00:00Z'),
        post(`Again ${url}`, '2026-11-01T23:43:05Z'),
        { ...post('https://en.wikipedia.org/w/index.php?diff=7&oldid=6', '2026-01-01T00:00:00Z'), reason: { $type: 'app.bsky.feed.defs#reasonRepost' } }
      ])
      assert.equal(posted.get('en:1383292064'), '2026-11-01T23:43:05Z')
      assert.isFalse(posted.has('en:7'))
    })

    it('reads link facets when the text is shortened', function() {
      const posted = logic.postedKeysFromFeed([
        post('Page edited by X en.wikipedia.org/w/index.php?...', '2026-01-01T00:00:00Z', {
          facets: [{ features: [{ uri: 'https://en.wikipedia.org/w/index.php?diff=42&oldid=41' }] }]
        })
      ])
      assert.isTrue(posted.has('en:42'))
    })
  })

  describe('classifyRevision', function() {
    const rev = { revid: 10, parentid: 9, timestamp: '2026-01-01T00:00:00Z', user: 'A', sha1: 'b' }
    const parent = { revid: 9, sha1: 'a' }
    const base = { lang: 'en', title: 'T', rev, parent, recorded: new Set(), blocked: new Set(), posted: new Map() }

    it('skips a revision already in the table', function() {
      assert.equal(logic.classifyRevision({ ...base, recorded: new Set(['en:10']) }), 'skip_recorded')
    })

    it('skips a null revision', function() {
      assert.equal(logic.classifyRevision({ ...base, parent: { revid: 9, sha1: 'b' } }), 'skip_null')
    })

    it('leaves out a hidden revision even if it was posted', function() {
      const entry = logic.classifyRevision({ ...base, rev: { ...rev, texthidden: true, sha1: undefined }, posted: new Map([['en:10', 'x']]) })
      assert.equal(entry.status, STATUS.HIDDEN)
    })

    it('leaves out a revision the bot refused, even if it is on Bluesky', function() {
      const entry = logic.classifyRevision({ ...base, blocked: new Set(['en:10']), posted: new Map([['en:10', 'x']]) })
      assert.equal(entry.status, STATUS.BLOCKED_BEFORE)
    })

    it('marks a Bluesky post missing from the table for insert as posted', function() {
      const entry = logic.classifyRevision({ ...base, posted: new Map([['en:10', '2026-01-01T00:00:05Z']]) })
      assert.equal(entry.status, STATUS.INSERT_POSTED)
      assert.equal(entry.posted_at, '2026-01-01T00:00:05Z')
    })

    it('sends everything else to screening', function() {
      const entry = logic.classifyRevision(base)
      assert.equal(entry.status, 'screen')
      assert.include(entry, { key: 'en:10', page: 'T', rev_id: 10, parent_id: 9, user: 'A' })
    })
  })

  it('statusForVerdict maps only safe to insert', function() {
    assert.equal(logic.statusForVerdict('safe'), STATUS.INSERT_UNPOSTED)
    assert.equal(logic.statusForVerdict('flagged'), STATUS.FLAGGED)
    assert.equal(logic.statusForVerdict('needs_gemini'), STATUS.NEEDS_GEMINI)
    assert.equal(logic.statusForVerdict('error'), STATUS.ERROR)
    assert.equal(logic.statusForVerdict(undefined), STATUS.ERROR)
  })

  describe('rowsToCommit', function() {
    const e = (key, status, timestamp) => ({ key, status, timestamp, row: { diff_url: key } })
    const entries = [
      e('a', STATUS.INSERT_UNPOSTED, '2026-01-01T00:00:00Z'),
      e('b', STATUS.INSERT_POSTED, '2026-03-01T00:00:00Z'),
      e('c', STATUS.FLAGGED, '2026-04-01T00:00:00Z'),
      e('d', STATUS.NEEDS_GEMINI, '2026-05-01T00:00:00Z'),
      e('f', STATUS.INSERT_UNPOSTED, '2026-02-01T00:00:00Z')
    ]

    it('returns only insert statuses, newest first', function() {
      assert.deepEqual(logic.rowsToCommit(entries, new Set()).map(x => x.key), ['b', 'f', 'a'])
    })

    it('skips committed rows before applying the limit', function() {
      assert.deepEqual(logic.rowsToCommit(entries, new Set(['b']), 1).map(x => x.key), ['f'])
    })
  })

  describe('parseArgs', function() {
    it('defaults to a dry run without Gemini', function() {
      assert.deepInclude(parseArgs([]), { commit: false, useGemini: false, sinceIso: logic.BACKFILL_SINCE })
    })

    it('refuses --commit without --limit or --all', function() {
      assert.throws(() => parseArgs(['--commit']), /--limit N or --all/)
      assert.equal(parseArgs(['--commit', '--limit', '10']).limit, 10)
      assert.isUndefined(parseArgs(['--commit', '--all']).limit)
    })

    it('refuses --commit with --gemini', function() {
      assert.throws(() => parseArgs(['--commit', '--all', '--gemini']), /never screens/)
    })
  })
})

describe('screenDiff', function() {
  const page = 'Gavin Newsom'
  const clean = { has_pii: false, entities: [] }
  const flagged = { has_pii: true, entities: [{ type: 'PHONE_NUMBER', start: 0, end: 3, score: 0.9 }] }

  function run(overrides = {}, deps = {}) {
    return screenDiff({
      html: diffHtml(page),
      page,
      useGemini: true,
      geminiLogFile: '/tmp/x.log',
      ...overrides,
      deps: { presidio: async () => clean, gemini: async () => { throw new Error('not expected') }, ...deps }
    })
  }

  it('is safe when Presidio finds nothing, without asking Gemini', async function() {
    assert.equal((await run()).verdict, 'safe')
  })

  it('is an error when the page name is missing', async function() {
    const result = await run({ html: '<table><td class="diff-addedline">x</td></table>' })
    assert.equal(result.verdict, 'error')
  })

  it('is an error when the diff belongs to another page', async function() {
    const result = await run({ html: diffHtml('Ed Lee') })
    assert.equal(result.verdict, 'error')
    assert.include(result.reason, 'Ed Lee')
  })

  it('is an error when there is no diff text', async function() {
    assert.equal((await run({ html: diffHtml(page, []) })).verdict, 'error')
  })

  it('is an error when Presidio fails, never safe', async function() {
    const result = await run({}, { presidio: async () => { throw new Error('timeout') } })
    assert.equal(result.verdict, 'error')
  })

  it('is an error when Presidio gives no answer', async function() {
    assert.equal((await run({}, { presidio: async () => ({}) })).verdict, 'error')
  })

  it('stops at needs_gemini when Gemini is off', async function() {
    const result = await run({ useGemini: false }, { presidio: async () => flagged })
    assert.equal(result.verdict, 'needs_gemini')
    assert.deepEqual(result.entities, ['PHONE_NUMBER'])
  })

  it('is safe when Gemini calls it a false positive, and passes the log file', async function() {
    let options
    const result = await run({}, { presidio: async () => flagged, gemini: async (t, e, p, o) => { options = o; return 'false_positive' } })
    assert.equal(result.verdict, 'safe')
    assert.deepEqual(options, { logFile: '/tmp/x.log' })
  })

  it('is flagged when Gemini confirms PII', async function() {
    assert.equal((await run({}, { presidio: async () => flagged, gemini: async () => 'confirmed' })).verdict, 'flagged')
  })

  it('is an error when Gemini is unavailable', async function() {
    assert.equal((await run({}, { presidio: async () => flagged, gemini: async () => 'unavailable' })).verdict, 'error')
  })
})

describe('edit-log row builder', function() {
  const { buildEditRow, recordEdit, listRecordedDiffUrls } = proxyquire('../lib/edit-log', {
    './geolocation': { getCountryCode: async () => 'US' }
  })
  let originalFetch, calls, env

  beforeEach(function() {
    originalFetch = global.fetch
    calls = []
    env = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SECRET_KEY }
    process.env.SUPABASE_URL = 'https://example.supabase.co'
    process.env.SUPABASE_SECRET_KEY = 'sb_secret_test'
  })

  afterEach(function() {
    global.fetch = originalFetch
    if (env.url === undefined) delete process.env.SUPABASE_URL
    else process.env.SUPABASE_URL = env.url
    if (env.key === undefined) delete process.env.SUPABASE_SECRET_KEY
    else process.env.SUPABASE_SECRET_KEY = env.key
  })

  it('builds a backfill row with posted_to_social false and the given time', async function() {
    const row = await buildEditRow({
      page: 'Ed Lee',
      diffUrl: 'https://en.wikipedia.org/w/index.php?diff=2&oldid=1',
      user: '8.8.8.8',
      postedAt: '2026-01-01T00:00:00Z',
      postedToSocial: false
    })
    assert.deepEqual(row, {
      article_title: 'Ed Lee',
      lang: 'en',
      diff_url: 'https://en.wikipedia.org/w/index.php?diff=2&oldid=1',
      posted_at: '2026-01-01T00:00:00Z',
      editor: '8.8.8.8',
      ip: '8.8.8.8',
      anonymous: true,
      editor_country: 'US',
      posted_to_social: false
    })
  })

  it('treats a temporary account as anonymous with no IP', async function() {
    const row = await buildEditRow({ page: 'P', diffUrl: 'https://en.wikipedia.org/w/index.php?diff=2&oldid=1', user: '~2026-63107-95', postedAt: 'x' })
    assert.include(row, { anonymous: true, ip: null, editor_country: null })
  })

  it('live recordEdit leaves posted_to_social out so the default applies', async function() {
    global.fetch = async (url, options) => { calls.push(JSON.parse(options.body)); return { ok: true, status: 201 } }
    await recordEdit({ page: 'P', url: 'https://en.wikipedia.org/w/index.php?diff=2&oldid=1', user: 'A' })
    assert.lengthOf(calls, 1)
    assert.notProperty(calls[0], 'posted_to_social')
  })

  it('listRecordedDiffUrls pages through the table', async function() {
    const ranges = []
    global.fetch = async (url, options) => {
      ranges.push(options.headers.Range)
      const size = ranges.length === 1 ? 1000 : 3
      return { ok: true, json: async () => Array.from({ length: size }, (_, i) => ({ diff_url: `u${i}` })) }
    }
    const urls = await listRecordedDiffUrls()
    assert.lengthOf(urls, 1003)
    assert.deepEqual(ranges, ['0-999', '1000-1999'])
  })

  it('listRecordedDiffUrls throws on a failed page', async function() {
    global.fetch = async () => ({ ok: false, status: 500 })
    let error
    try { await listRecordedDiffUrls() } catch (e) { error = e }
    assert.match(error.message, /500/)
  })
})
