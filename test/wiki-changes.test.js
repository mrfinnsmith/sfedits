const { describe, it, beforeEach, afterEach } = require('mocha')
const { assert } = require('chai')
const { EventEmitter } = require('events')
const irc = require('irc')
const { parseMessage, langFromChannel, channelForLang, WikiChanges } = require('../lib/wiki-changes')

// Builds a raw wikimedia IRC message string that satisfies the regex used by
// parseMessage (copied verbatim from the old wikichanges library). Verified
// against the exact regex with a standalone node script before use here.
function buildRawMessage({ page, flag = '', url, user, delta, comment }) {
  return '\x0314[[\x0307' + page + '\x0314]]\x034 ' + flag + '\x0310' + 'X' +
    '\x0302' + url + '\x03' + 'Y' +
    '\x0303' + user + '\x03' + 'Z' +
    '\x03 ' + delta + ' \x0310' + comment + '\x03'
}

// Builds a line in the exact shape Wikimedia's IRC feed sends, so a test can
// cut it at any offset the way the feed's 450-character limit does.
function buildIrcLine({ page, flags = '', url, user, delta = '(+1)', comment = '' }) {
  return '\x0314[[\x0307' + page + '\x0314]]\x034 ' + flags + '\x0310 \x0302' + url + '\x03 ' +
    '\x035*\x03 \x0303' + user + '\x03 \x035*\x03 ' + delta + ' \x0310' + comment + '\x03 '
}

const CHANNEL = '#id.wikipedia'
const KAMISATO_URL = 'https://id.wikipedia.org/w/index.php?oldid=30138874&rcid=85590766'
const NANCY_URL = 'https://id.wikipedia.org/w/index.php?diff=30138875&oldid=30067137&rcid=85590786'
const LONG_SUMMARY = 'Memperluas bagian awal dengan latar belakang bersumber tentang kehidupan awal dan karier, ' +
  'memindahkan daftar penghargaan ke bagian tersendiri, dan memperbaiki beberapa referensi yang mengarah ' +
  'ke halaman yang sudah tidak ada di wiki ini. Nilai pada kotak informasi tidak diubah untuk saat ini, ' +
  'dan paragraf yang diulang di bagian karier sudah dihapus.'

function kamisatoLine() {
  return buildIrcLine({
    page: 'Kamisato Ayaka', flags: '!N', url: KAMISATO_URL, user: 'Yogwi21',
    delta: '(+3000)', comment: LONG_SUMMARY
  })
}

function nancyLine() {
  return buildIrcLine({
    page: 'Nancy Pelosi', url: NANCY_URL, user: 'OnAir21', delta: '(+36)', comment: ''
  })
}

describe('lib/wiki-changes', function() {
  describe('parseMessage', function() {
    it('parses a realistic wikimedia IRC message', function() {
      const raw = buildRawMessage({
        page: 'Kamala Harris',
        url: 'https://simple.wikipedia.org/w/index.php?diff=10980485&oldid=10980452',
        user: 'ExampleUser',
        delta: '(+25)',
        comment: 'fixed typo'
      })
      const edit = parseMessage('#simple.wikipedia', raw)

      assert.isNotNull(edit)
      assert.equal(edit.channel, '#simple.wikipedia')
      assert.equal(edit.page, 'Kamala Harris')
      assert.equal(edit.pageUrl, 'https://simple.wikipedia.org/wiki/Kamala_Harris')
      assert.equal(edit.url, 'https://simple.wikipedia.org/w/index.php?diff=10980485&oldid=10980452')
      assert.equal(edit.user, 'ExampleUser')
      assert.equal(edit.wikipedia, 'simple')
      assert.equal(edit.delta, 25)
      assert.equal(edit.comment, 'fixed typo')
      assert.isFalse(edit.anonymous)
    })

    it('marks IPv4 users as anonymous', function() {
      const raw = buildRawMessage({
        page: 'Test Page',
        url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: '192.168.1.1',
        delta: '(-3)',
        comment: 'removed spam'
      })
      const edit = parseMessage('#en.wikipedia', raw)

      assert.isNotNull(edit)
      assert.isTrue(edit.anonymous)
      assert.equal(edit.delta, -3)
    })

    it('marks IPv6 users as anonymous', function() {
      const raw = buildRawMessage({
        page: 'Test Page',
        url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
        delta: '(+1)',
        comment: 'edit'
      })
      const edit = parseMessage('#en.wikipedia', raw)

      assert.isNotNull(edit)
      assert.isTrue(edit.anonymous)
    })

    it('marks Wikipedia temporary accounts as anonymous', function() {
      const raw = buildRawMessage({
        page: 'Test Page',
        url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: '~2026-42504-55',
        delta: '(+1)',
        comment: 'edit'
      })
      const edit = parseMessage('#en.wikipedia', raw)

      assert.isNotNull(edit)
      assert.isTrue(edit.anonymous)
    })

    it('marks short temporary-account names with one dash group as anonymous', function() {
      const raw = buildRawMessage({
        page: 'Test Page',
        url: 'https://cs.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: '~2026-67040',
        delta: '(+1)',
        comment: 'edit'
      })
      const edit = parseMessage('#cs.wikipedia', raw)

      assert.isNotNull(edit)
      assert.isTrue(edit.anonymous)
    })

    it('does not mark a registered name that only starts with a tilde as anonymous', function() {
      const raw = buildRawMessage({
        page: 'Test Page',
        url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: '~Tilde',
        delta: '(+1)',
        comment: 'edit'
      })
      const edit = parseMessage('#en.wikipedia', raw)

      assert.isNotNull(edit)
      assert.isFalse(edit.anonymous)
    })

    it('does not mark names that are not temporary-account patterns as anonymous', function() {
      for (const user of ['Patandor', '~Foo']) {
        const raw = buildRawMessage({
          page: 'Test Page',
          url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
          user,
          delta: '(+1)',
          comment: 'edit'
        })
        const edit = parseMessage('#en.wikipedia', raw)

        assert.isNotNull(edit)
        assert.isFalse(edit.anonymous, user)
      }
    })

    it('detects robot and newPage flags', function() {
      const raw = buildRawMessage({
        page: 'Test Page',
        flag: 'BN',
        url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: 'BotUser',
        delta: '(+1)',
        comment: 'new page created'
      })
      const edit = parseMessage('#en.wikipedia', raw)

      assert.isNotNull(edit)
      assert.equal(edit.flag, 'BN')
      assert.isTrue(edit.robot)
      assert.isTrue(edit.newPage)
    })

    it('detects unpatrolled flag', function() {
      const raw = buildRawMessage({
        page: 'Test Page',
        flag: '!',
        url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: 'SomeUser',
        delta: '(+1)',
        comment: 'edit'
      })
      const edit = parseMessage('#en.wikipedia', raw)

      assert.isNotNull(edit)
      assert.isTrue(edit.unpatrolled)
    })

    it('returns null delta when no delta is present in the message', function() {
      const raw = buildRawMessage({
        page: 'Test Page',
        url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: 'SomeUser',
        delta: 'no delta here',
        comment: 'edit'
      })
      const edit = parseMessage('#en.wikipedia', raw)

      assert.isNotNull(edit)
      assert.isNull(edit.delta)
    })

    it('returns null for garbage input that does not match the regex', function() {
      assert.isNull(parseMessage('#en.wikipedia', 'this is not a wikimedia IRC message at all'))
      assert.isNull(parseMessage('#en.wikipedia', ''))
    })

    it('keeps today\'s result for a line MESSAGE_RE parses with an empty URL', function() {
      const raw = buildIrcLine({
        page: 'Log Entry', flags: 'N', url: '', user: 'SomeUser', delta: '(+5)', comment: 'created log'
      })
      const edit = parseMessage(CHANNEL, raw)

      assert.isNotNull(edit)
      assert.equal(edit.url, '')
      assert.equal(edit.page, 'Log Entry')
      assert.equal(edit.user, 'SomeUser')
      assert.equal(edit.delta, 5)
      assert.equal(edit.comment, 'created log')
      assert.isTrue(edit.newPage)
    })
  })

  describe('cut-off lines', function() {
    it('recovers a cut-off new-page line with the fields that survived', function() {
      const full = kamisatoLine()
      const cut = full.slice(0, 450)

      // The cut must land inside the summary, after the delta, so the test
      // covers the case where the delta survived and only the summary did not.
      assert.isAbove(full.length, 450)
      assert.isAbove(450, full.lastIndexOf('\x0310'))

      const edit = parseMessage(CHANNEL, cut)

      assert.isNotNull(edit)
      assert.equal(edit.page, 'Kamisato Ayaka')
      assert.equal(edit.url, KAMISATO_URL)
      assert.equal(edit.user, 'Yogwi21')
      assert.isTrue(edit.newPage)
      assert.isTrue(edit.unpatrolled)
      assert.equal(edit.delta, 3000)
      assert.isNull(edit.comment)
    })

    it('returns the same fields as a full parse, with comment null', function() {
      const full = parseMessage(CHANNEL, kamisatoLine())
      const recovered = parseMessage(CHANNEL, kamisatoLine().slice(0, 450))

      assert.deepEqual(Object.keys(recovered).sort(), Object.keys(full).sort())
      assert.equal(recovered.channel, full.channel)
      assert.equal(recovered.pageUrl, full.pageUrl)
      assert.equal(recovered.userUrl, full.userUrl)
      assert.equal(recovered.wikipedia, 'id')
      assert.equal(recovered.flag, full.flag)
      assert.equal(recovered.robot, full.robot)
      assert.equal(recovered.anonymous, full.anonymous)
    })

    it('recovers a bold delta when the cut lands inside the summary', function() {
      const full = buildIrcLine({
        page: 'Test Page', url: 'https://id.wikipedia.org/w/index.php?diff=5&oldid=4',
        user: 'Yogwi21', delta: '(\x02-749\x02)', comment: LONG_SUMMARY
      })
      assert.isAbove(full.length, 450)

      const edit = parseMessage(CHANNEL, full.slice(0, 450))

      assert.isNotNull(edit)
      assert.equal(edit.delta, -749)
      assert.isNull(edit.comment)
    })

    it('refuses a line cut inside the title', function() {
      const cut = kamisatoLine().slice(0, 14)

      assert.isNull(parseMessage(CHANNEL, cut))
    })

    it('refuses a line cut inside the URL before its closing marker', function() {
      const full = buildIrcLine({
        page: 'Test Page', url: 'https://id.wikipedia.org/w/index.php?diff=30138875&oldid=30067137',
        user: 'Yogwi21', delta: '(+3000)', comment: LONG_SUMMARY
      })
      const cut = full.slice(0, full.indexOf('diff=') + 'diff=3013'.length)

      assert.isNull(parseMessage(CHANNEL, cut))
    })

    it('refuses a line cut inside the user name', function() {
      const full = kamisatoLine()
      const cut = full.slice(0, full.indexOf('Yogwi21') + 3)

      assert.isNull(parseMessage(CHANNEL, cut))
    })

    it('refuses a cut line whose URL host is not the channel wiki', function() {
      const full = buildIrcLine({
        page: 'Test Page', url: 'https://en.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: 'SomeUser', delta: '(+1)', comment: LONG_SUMMARY
      })
      assert.isAbove(full.length, 450)

      assert.isNull(parseMessage(CHANNEL, full.slice(0, 450)))
    })

    it('refuses a cut line whose URL is not a Wikipedia URL', function() {
      const full = buildIrcLine({
        page: 'Test Page', url: 'https://evil.example.com/w/index.php?diff=1&oldid=2',
        user: 'SomeUser', delta: '(+1)', comment: LONG_SUMMARY
      })
      assert.isAbove(full.length, 450)

      assert.isNull(parseMessage(CHANNEL, full.slice(0, 450)))
    })

    it('refuses a cut line with an unexpected flag', function() {
      const full = buildIrcLine({
        page: 'Test Page', flags: '!Q', url: 'https://id.wikipedia.org/w/index.php?diff=1&oldid=2',
        user: 'SomeUser', delta: '(+1)', comment: LONG_SUMMARY
      })
      assert.isAbove(full.length, 450)

      assert.isNull(parseMessage(CHANNEL, full.slice(0, 450)))
    })

    it('refuses a cut line whose URL is on the right wiki but not an article or diff URL', function() {
      // Host matches the channel, so only the URL shape check can refuse it.
      // The summary has no closing \x03, so MESSAGE_RE does not parse the line.
      const full = buildIrcLine({
        page: 'Test Page', url: 'https://id.wikipedia.org/wiki/Nancy_Pelosi',
        user: 'Yogwi21', delta: '(+3000)', comment: LONG_SUMMARY
      })
      assert.isAbove(full.length, 450)

      assert.isNull(parseMessage(CHANNEL, full.slice(0, 450)))
    })

    it('refuses a cut line whose text after the user is not the expected tail', function() {
      // Title, URL and user are complete and closed, so only the tail check can
      // refuse it. Nothing after the user closer is a \x0310 marker, so MESSAGE_RE
      // does not parse the line.
      const line = '\x0314[[\x0307Test Page\x0314]]\x034 \x0310 \x0302https://id.wikipedia.org/w/index.php?diff=5&oldid=4\x03 ' +
        '\x035*\x03 \x0303OnAir21\x03 junk text'

      assert.isNull(parseMessage(CHANNEL, line))
    })

    it('returns null or the full line\'s fields at every cut offset', function() {
      const lines = [
        buildIrcLine({ page: 'Kamisato Ayaka', flags: '!N', url: KAMISATO_URL, user: 'Yogwi21', delta: '(+3000)', comment: 'ringkasan singkat' }),
        buildIrcLine({ page: '東京タワー', url: 'https://ja.wikipedia.org/w/index.php?diff=77&oldid=76', user: 'Yogwi21', delta: '(-12)', comment: 'ubah 東京' }),
        buildIrcLine({ page: '🌉 Golden Gate', flags: 'N', url: 'https://en.wikipedia.org/w/index.php?diff=8&oldid=7', user: '192.168.10.5', delta: '(+4)', comment: 'new emoji page' }),
        buildIrcLine({ page: 'Test Page', url: 'https://id.wikipedia.org/w/index.php?diff=5&oldid=4', user: 'Yogwi21', delta: '(\x02-749\x02)', comment: 'bold delta' })
      ]
      const channelFor = line => line.indexOf('ja.wikipedia') >= 0 ? '#ja.wikipedia' :
        line.indexOf('en.wikipedia') >= 0 ? '#en.wikipedia' : CHANNEL
      let recovered = 0

      for (const raw of lines) {
        const channel = channelFor(raw)
        const full = parseMessage(channel, raw)
        assert.isNotNull(full, 'full line must parse: ' + raw)

        for (let len = 0; len <= raw.length; len++) {
          const edit = parseMessage(channel, raw.slice(0, len))
          if (edit === null) {
            continue
          }
          // The last two characters are the comment's closing \x03 and a space.
          // Cuts shorter than that can only be parsed by recovery, so only they
          // count toward the non-vacuity check below.
          if (len < raw.length - 2) {
            recovered++
          }
          const where = JSON.stringify(raw.slice(0, len))
          assert.equal(edit.page, full.page, 'page at ' + where)
          assert.equal(edit.url, full.url, 'url at ' + where)
          assert.equal(edit.user, full.user, 'user at ' + where)
          if (edit.delta !== null) {
            assert.equal(edit.delta, full.delta, 'delta at ' + where)
          }
        }
      }

      assert.isAbove(recovered, 0)
    })
  })

  describe('langFromChannel / channelForLang', function() {
    it('round-trips simple language codes', function() {
      assert.equal(langFromChannel('#en.wikipedia'), 'en')
      assert.equal(channelForLang('en'), '#en.wikipedia')
    })

    it('round-trips hyphenated language codes like zh-yue', function() {
      assert.equal(langFromChannel('#zh-yue.wikipedia'), 'zh-yue')
      assert.equal(channelForLang('zh-yue'), '#zh-yue.wikipedia')
    })

    it('round-trips the simple English wiki code', function() {
      assert.equal(langFromChannel('#simple.wikipedia'), 'simple')
      assert.equal(channelForLang('simple'), '#simple.wikipedia')
    })
  })

  describe('WikiChanges', function() {
    it('stores the channels passed to the constructor', function() {
      const channels = ['#en.wikipedia', '#simple.wikipedia', '#zh-yue.wikipedia']
      const wc = new WikiChanges({ ircNickname: 'testbot', channels: channels })

      assert.deepEqual(wc.channels, channels)
    })

    describe('listen', function() {
      let originalClient
      let clients

      // Replaces irc.Client with a plain EventEmitter so a test can emit IRC
      // 'message' events. Production code reads irc.Client at call time, so
      // the swap needs no change to lib/wiki-changes.js.
      beforeEach(function() {
        originalClient = irc.Client
        clients = []
        irc.Client = function() {
          const client = new EventEmitter()
          clients.push(client)
          return client
        }
      })

      afterEach(function() {
        irc.Client = originalClient
      })

      function listenAndCollect() {
        const wc = new WikiChanges({ ircNickname: 'testbot', channels: [CHANNEL] })
        const edits = []
        wc.listen(edit => edits.push(edit))
        return { client: clients[0], edits }
      }

      it('keeps no state between lines: a cut-off line does not corrupt the next edit', function() {
        const { client, edits } = listenAndCollect()

        client.emit('message', 'wikimedia', CHANNEL, kamisatoLine().slice(0, 450))
        client.emit('message', 'wikimedia', CHANNEL, nancyLine())

        assert.equal(edits.length, 2)
        assert.equal(edits[0].page, 'Kamisato Ayaka')
        assert.equal(edits[1].page, 'Nancy Pelosi')
        assert.equal(edits[1].url, NANCY_URL)
        assert.equal(edits[1].user, 'OnAir21')
        assert.equal(edits[1].delta, 36)
      })

      it('delivers only the good line when the line before it is unrecoverable', function() {
        const { client, edits } = listenAndCollect()

        client.emit('message', 'wikimedia', CHANNEL, kamisatoLine().slice(0, 14))
        client.emit('message', 'wikimedia', CHANNEL, nancyLine())

        assert.equal(edits.length, 1)
        assert.equal(edits[0].page, 'Nancy Pelosi')
        assert.equal(edits[0].url, NANCY_URL)
      })
    })
  })
})
