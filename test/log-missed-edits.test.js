const { describe, it, afterEach } = require('mocha')
const { assert } = require('chai')
const { logMissedEdits } = require('../lib/log-missed-edits')
const missedEdits = require('../lib/missed-edits')
const { screenDiffUrl, presidioHealthy } = require('../lib/pii-screen')
const { getRevision } = require('../lib/wikipedia-api')

const { LOG_STATUS, LOG_SINCE, MAX_LOG_ATTEMPTS, MAX_SCREENS_PER_RUN } = missedEdits

const NOW = Date.parse('2026-12-05T20:00:00Z')
const ENV = { GEMINI_API_KEY: 'k' }
const CFG = { url: 'https://db.test', key: 'secret' }

function entry(overrides = {}) {
  const revId = overrides.rev_id || 900
  return missedEdits.initLog({
    key: `en:${revId}`,
    lang: 'en',
    page: 'Foo',
    rev_id: revId,
    timestamp: '2026-12-05T18:00:00Z',
    diff_url: `https://en.wikipedia.org/w/index.php?diff=${revId}&oldid=1`,
    reason: 'screenshot_failed',
    detail: null,
    ...overrides
  })
}

function revisionFor(revid, overrides = {}) {
  return { revid, parentid: revid - 1, timestamp: '2026-12-05T18:00:00Z', user: 'Someone', sha1: 'abc', ...overrides }
}

// Deps that record every call. verdicts maps rev id -> screening result.
function fakeDeps({ verdicts = {}, revs = {}, presidioUp = true, insertOk = true, feed = [], feedThrows = false, cfg = CFG } = {}) {
  const calls = { screened: [], inserted: [], feed: 0, health: 0 }
  const deps = {
    supabaseConfig: () => cfg,
    presidioHealthy: async () => { calls.health++; return presidioUp },
    getRevision: async (lang, revid) => (revid in revs ? revs[revid] : revisionFor(revid)),
    screenDiffUrl: async (args) => {
      calls.screened.push(args)
      const revid = Number(new URL(args.diffUrl).searchParams.get('diff'))
      return verdicts[revid] || { verdict: 'safe', reason: 'no PII found', entities: [] }
    },
    buildEditRow: async (fields) => ({
      diff_url: fields.diffUrl,
      posted_at: fields.postedAt,
      editor: fields.user,
      article_title: fields.page,
      posted_to_social: fields.postedToSocial
    }),
    insertEditRow: async (row) => {
      calls.inserted.push(row)
      return insertOk ? { ok: true, status: 201 } : { ok: false, status: 500, detail: 'boom' }
    },
    fetchRecentFeed: async () => {
      calls.feed++
      if (feedThrows) throw new Error('feed down')
      return feed
    }
  }
  return { deps, calls }
}

const account = { bluesky: { identifier: 'bot.bsky.social' }, pii_blocking: { blocked_entity_types: ['EMAIL_ADDRESS'] } }
const run = (entries, deps, env = ENV) => logMissedEdits({ entries, account, now: NOW, env, deps, geminiLogFile: '/tmp/g.log' })

describe('logging missed edits to the edit log (sfedits#47)', function() {
  describe('initLog', function() {
    it('marks edits after the backfill as pending and older ones as before the cutoff', function() {
      const after = missedEdits.initLog({ timestamp: '2026-12-02T20:21:33Z' })
      const before = missedEdits.initLog({ timestamp: '2026-11-28T08:10:28Z' })
      assert.deepEqual(after.log, { status: LOG_STATUS.PENDING, attempts: 0 })
      assert.deepEqual(before.log, { status: LOG_STATUS.BEFORE_CUTOFF })
      assert.equal(Date.parse(LOG_SINCE), Date.parse('2026-12-02T14:08:49Z'))
    })

    it('leaves an entry that already has a status alone', function() {
      const e = { timestamp: '2026-12-05T00:00:00Z', log: { status: LOG_STATUS.INSERTED } }
      assert.equal(missedEdits.initLog(e).log.status, LOG_STATUS.INSERTED)
    })
  })

  it('inserts a safe edit as not posted, with the Wikipedia edit time', async function() {
    const e = entry()
    const { deps, calls } = fakeDeps()
    const { problems } = await run([e], deps)
    assert.deepEqual(problems, [])
    assert.equal(e.log.status, LOG_STATUS.INSERTED)
    assert.isUndefined(e.log.row)
    assert.lengthOf(calls.inserted, 1)
    assert.equal(calls.inserted[0].posted_to_social, false)
    assert.equal(calls.inserted[0].posted_at, '2026-12-05T18:00:00Z')
    assert.equal(calls.inserted[0].diff_url, 'https://en.wikipedia.org/w/index.php?diff=900&oldid=899')
  })

  it('screens with Gemini, the account blocked types and the given Gemini log', async function() {
    const { deps, calls } = fakeDeps()
    await run([entry()], deps)
    assert.isTrue(calls.screened[0].useGemini)
    assert.deepEqual(calls.screened[0].blockedEntityTypes, ['EMAIL_ADDRESS'])
    assert.equal(calls.screened[0].geminiLogFile, '/tmp/g.log')
    assert.equal(calls.screened[0].page, 'Foo')
  })

  it('leaves out an edit Gemini confirms as PII', async function() {
    const e = entry()
    const { deps, calls } = fakeDeps({ verdicts: { 900: { verdict: 'flagged', reason: 'Gemini: PII confirmed', entities: ['PHONE_NUMBER'] } } })
    await run([e], deps)
    assert.equal(e.log.status, LOG_STATUS.FLAGGED)
    assert.lengthOf(calls.inserted, 0)
  })

  it('leaves out hidden and deleted revisions without screening them', async function() {
    const hidden = entry({ rev_id: 901 })
    const gone = entry({ rev_id: 902 })
    const { deps, calls } = fakeDeps({ revs: { 901: revisionFor(901, { texthidden: true }), 902: null } })
    await run([hidden, gone], deps)
    assert.equal(hidden.log.status, LOG_STATUS.HIDDEN)
    assert.equal(gone.log.status, LOG_STATUS.GONE)
    assert.lengthOf(calls.screened, 0)
    assert.lengthOf(calls.inserted, 0)
  })

  it('retries a screening error and gives up after the last attempt', async function() {
    const e = entry()
    const { deps, calls } = fakeDeps({ verdicts: { 900: { verdict: 'error', reason: 'PII service: timed out', entities: [] } } })
    for (let i = 1; i < MAX_LOG_ATTEMPTS; i++) {
      await run([e], deps)
      assert.equal(e.log.status, LOG_STATUS.PENDING)
      assert.equal(e.log.attempts, i)
    }
    await run([e], deps)
    assert.equal(e.log.status, LOG_STATUS.GAVE_UP)
    assert.equal(e.log.reason, 'PII service: timed out')
    await run([e], deps)
    assert.lengthOf(calls.screened, MAX_LOG_ATTEMPTS)
    assert.lengthOf(calls.inserted, 0)
  })

  it('does not screen or count an attempt while pii-service is down', async function() {
    const e = entry()
    const { deps, calls } = fakeDeps({ presidioUp: false })
    await run([e], deps)
    assert.equal(e.log.status, LOG_STATUS.PENDING)
    assert.equal(e.log.attempts, 0)
    assert.lengthOf(calls.screened, 0)
  })

  it('keeps an edit pending when its revision cannot be looked up', async function() {
    const e = entry()
    const { deps, calls } = fakeDeps()
    deps.getRevision = async () => { throw new Error('maxlag') }
    const { problems } = await run([e], deps)
    assert.deepEqual(problems, [])
    assert.equal(e.log.status, LOG_STATUS.PENDING)
    assert.equal(e.log.attempts, 0)
    assert.lengthOf(calls.screened, 0)
  })

  it(`screens at most ${MAX_SCREENS_PER_RUN} edits per run, oldest first`, async function() {
    const entries = [905, 904, 903, 902, 901].map((id, i) => entry({ rev_id: id, timestamp: `2026-12-05T1${i}:00:00Z` }))
    const { deps, calls } = fakeDeps()
    await run(entries, deps)
    assert.lengthOf(calls.screened, MAX_SCREENS_PER_RUN)
    assert.deepEqual(calls.screened.map(c => c.diffUrl.match(/diff=(\d+)/)[1]), ['905', '904', '903'])
    assert.equal(entries[4].log.status, LOG_STATUS.PENDING)
    await run(entries, deps)
    assert.isTrue(entries.every(e => e.log.status === LOG_STATUS.INSERTED))
  })

  it('does nothing for edits from before the cutoff', async function() {
    const old = entry({ timestamp: '2026-11-28T08:10:28Z' })
    const { deps, calls } = fakeDeps()
    await run([old], deps)
    assert.equal(old.log.status, LOG_STATUS.BEFORE_CUTOFF)
    assert.equal(calls.health, 0)
    assert.lengthOf(calls.screened, 0)
  })

  describe('post_failed edits (Mastodon failed after Bluesky, sfedits#56)', function() {
    const feedFor = (revid, createdAt) => [{
      post: { record: { text: `Foo edited https://en.wikipedia.org/w/index.php?diff=${revid}&oldid=${revid - 1}`, createdAt } }
    }]

    it('inserts one on the Bluesky feed as posted, unscreened, at the Bluesky post time', async function() {
      const e = entry({ reason: 'post_failed' })
      const { deps, calls } = fakeDeps({ feed: feedFor(900, '2026-12-05T18:01:00Z') })
      await run([e], deps)
      assert.equal(e.log.status, LOG_STATUS.INSERTED_POSTED)
      assert.lengthOf(calls.screened, 0)
      assert.equal(calls.inserted[0].posted_to_social, true)
      assert.equal(calls.inserted[0].posted_at, '2026-12-05T18:01:00Z')
    })

    it('screens one that is not on the feed and logs it as not posted', async function() {
      const e = entry({ reason: 'post_failed' })
      const { deps, calls } = fakeDeps({ feed: feedFor(777, '2026-12-05T18:01:00Z') })
      await run([e], deps)
      assert.lengthOf(calls.screened, 1)
      assert.equal(e.log.status, LOG_STATUS.INSERTED)
      assert.equal(calls.inserted[0].posted_to_social, false)
    })

    it('waits when the feed cannot be read', async function() {
      const e = entry({ reason: 'post_failed' })
      const { deps, calls } = fakeDeps({ feedThrows: true })
      const { problems } = await run([e], deps)
      assert.deepEqual(problems, [])
      assert.equal(e.log.status, LOG_STATUS.PENDING)
      assert.lengthOf(calls.screened, 0)
    })

    it('reads the feed only when a post_failed edit is pending', async function() {
      const { deps, calls } = fakeDeps()
      await run([entry()], deps)
      assert.equal(calls.feed, 0)
    })
  })

  describe('problems that need a human', function() {
    it('reports missing Supabase or Gemini config and changes nothing', async function() {
      const e = entry()
      const { deps, calls } = fakeDeps({ cfg: null })
      const { problems } = await run([e], deps, {})
      assert.lengthOf(problems, 1)
      assert.include(problems[0], 'SUPABASE_URL/SUPABASE_SECRET_KEY')
      assert.include(problems[0], 'GEMINI_API_KEY')
      assert.equal(e.log.status, LOG_STATUS.PENDING)
      assert.lengthOf(calls.screened, 0)
    })

    it('says nothing about config when there is nothing to log', async function() {
      const { deps } = fakeDeps({ cfg: null })
      const { problems } = await run([entry({ timestamp: '2026-11-01T00:00:00Z' })], deps, {})
      assert.deepEqual(problems, [])
    })

    it('keeps the decided row when the insert fails and retries it without screening again', async function() {
      const e = entry()
      const failing = fakeDeps({ insertOk: false })
      const first = await run([e], failing.deps)
      assert.lengthOf(first.problems, 1)
      assert.equal(e.log.status, LOG_STATUS.TO_INSERT)
      assert.equal(e.log.row.posted_to_social, false)

      const working = fakeDeps()
      const second = await run([e], working.deps)
      assert.deepEqual(second.problems, [])
      assert.equal(e.log.status, LOG_STATUS.INSERTED)
      assert.lengthOf(working.calls.screened, 0)
      assert.lengthOf(working.calls.inserted, 1)
    })
  })

  describe('buildLogFailureMessage', function() {
    it('names each edit, why screening failed and its diff link', function() {
      const e = entry()
      e.log = { status: LOG_STATUS.GAVE_UP, reason: 'PII service: timed out' }
      const text = missedEdits.buildLogFailureMessage([e], 500)
      assert.include(text, `could not add 1 missed edit to the edit log. Screening failed ${MAX_LOG_ATTEMPTS} times.`)
      assert.include(text, 'Foo (en): PII service: timed out')
      assert.include(text, e.diff_url)
    })

    it('stays under the length limit', function() {
      const many = Array.from({ length: 20 }, (_, i) => {
        const e = entry({ rev_id: 1000 + i })
        e.log = { status: LOG_STATUS.GAVE_UP, reason: 'PII service: timed out' }
        return e
      })
      const text = missedEdits.buildLogFailureMessage(many, 300)
      assert.isAtMost(text.length, 300)
      assert.match(text, /\+\d+ more/)
    })
  })
})

describe('pii-screen helpers for the missed-edit checker', function() {
  it('screenDiffUrl reports a failed diff fetch as an error', async function() {
    const thrown = await screenDiffUrl({ diffUrl: 'https://x', page: 'Foo', useGemini: true, deps: { fetchDiffPage: async () => { throw new Error('reset') } } })
    assert.equal(thrown.verdict, 'error')
    assert.include(thrown.reason, 'reset')
    const notFound = await screenDiffUrl({ diffUrl: 'https://x', page: 'Foo', useGemini: true, deps: { fetchDiffPage: async () => ({ status: 404, html: '' }) } })
    assert.equal(notFound.verdict, 'error')
    assert.include(notFound.reason, '404')
  })

  it('screenDiffUrl screens the fetched page', async function() {
    const html = '<script>"wgPageName":"Foo"</script><td class="diff-addedline">hello there</td>'
    const result = await screenDiffUrl({
      diffUrl: 'https://x',
      page: 'Foo',
      useGemini: true,
      deps: { fetchDiffPage: async () => ({ status: 200, html }), presidio: async () => ({ has_pii: false }) }
    })
    assert.equal(result.verdict, 'safe')
    assert.equal(result.diff_chars, 'hello there'.length)
  })

  it('presidioHealthy is true only for an OK health answer', async function() {
    assert.isTrue(await presidioHealthy(async () => ({ ok: true })))
    assert.isFalse(await presidioHealthy(async () => ({ ok: false })))
    assert.isFalse(await presidioHealthy(async () => { throw new Error('ENOTFOUND pii-service') }))
  })
})

describe('getRevision', function() {
  const realFetch = global.fetch
  afterEach(function() { global.fetch = realFetch })

  const respond = body => async () => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => body })

  it('returns the revision for a known id', async function() {
    global.fetch = respond({ query: { pages: [{ title: 'Foo', revisions: [{ revid: 5, parentid: 4, user: 'A', sha1: 'x' }] }] } })
    assert.deepInclude(await getRevision('en', 5), { revid: 5, user: 'A' })
  })

  it('returns null for an id Wikipedia lists as bad', async function() {
    global.fetch = respond({ batchcomplete: true, query: { badrevids: { 5: { revid: 5, missing: true } } } })
    assert.isNull(await getRevision('en', 5))
  })
})
