// Minimal replacement for the `wikichanges` npm package (issue #9). That
// library resolved wiki names and joined channels from a hardcoded 41-channel
// table, so any watched wiki outside the table was silently unreachable. Here
// the caller supplies the channel list (derived from the watchlist), the wiki
// identity is the language code in the channel name, and there is no table.
//
// The message regex is copied verbatim from wikichanges 0.2.9; it has parsed
// the production feed for years and is not worth rewriting.
//
// The feed cuts lines longer than 450 characters with no continuation message.
// Each IRC message is parsed on its own. A cut line is recovered only when every
// field that was kept is complete, and the rest of the line is refused.

const os = require('os')
const irc = require('irc')
const { isAnonymous } = require('./editor-identity')

// '#simple.wikipedia' -> 'simple'
function langFromChannel(channel) {
  return channel.replace(/^#/, '').replace(/\.wikipedia$/, '')
}

// 'simple' -> '#simple.wikipedia'
function channelForLang(lang) {
  return `#${lang}.wikipedia`
}

const MESSAGE_RE = /\x0314\[\[\x0307(.+?)\x0314\]\]\x034 (.*?)\x0310.*\x0302(.*?)\x03.+\x0303(.+?)\x03.+\x03 (.*) \x0310(.*)\x03.*/

// Recovery for a cut-off line. Every captured field must be followed by its own
// closing marker inside the line, so a cut can never leave a field that merely
// looks complete:
//   title: \x0314]]   flags: \x0310 (then " \x0302")   url: \x03   user: \x03
// Control bytes (\x00-\x1f) are banned inside title, flags, url and user; a cut
// line has no marker after the cut, so the cut field can never satisfy its closer.
// Anything after the user's closer must be a clean prefix of the canonical tail
// " \x035*\x03 (+N) \x0310<comment>\x03", or a complete delta; otherwise null.
const STRICT = /^\x0314\[\[\x0307([^\x00-\x1f]+)\x0314\]\]\x034 ([^\x00-\x1f]*)\x0310 \x0302(https:\/\/[a-z0-9-]+\.wikipedia\.org\/[^\x00-\x1f\s]+)\x03 \x035\*\x03 \x0303([^\x00-\x1f]+)\x03(.*)$/s
const CANON = ' \x035*\x03 ('
const TAIL_DELTA = /^ \x035\*\x03 \(\x02?([+-]\d+)\x02?\)(?: .*)?$/s
const URL_TAIL = /^https:\/\/[a-z0-9-]+\.wikipedia\.org\/w\/index\.php\?(?:diff=(?:\d+|prev|next)&oldid=\d+|oldid=\d+)(?:&rcid=\d+)?$/

// True when the text after the user's closer could still be a cut-off tail:
// a prefix of the canonical tail, or a partial delta such as " (+3".
function isTailPrefix(rest) {
  return CANON.startsWith(rest) || /^ \x035\*\x03 \(\x02?[+-]?\d*\x02?$/.test(rest)
}

// Shared by both paths so a recovered edit has exactly the fields of a full parse.
function buildEdit(channel, fields) {
  const { page, flag, url, user, delta, comment } = fields
  const lang = langFromChannel(channel)
  const wikipediaUrl = `https://${channel.replace('#', '')}.org`

  return {
    channel,
    flag,
    page,
    pageUrl: `${wikipediaUrl}/wiki/${page.replace(/ /g, '_')}`,
    url,
    delta,
    comment,
    wikipedia: lang,
    user,
    userUrl: `${wikipediaUrl}/wiki/User:${user}`,
    unpatrolled: flag.includes('!'),
    newPage: flag.includes('N'),
    robot: flag.includes('B'),
    // IP address or temporary account; the rule lives in editor-identity.js.
    anonymous: isAnonymous(user)
  }
}

function parseFullMessage(channel, msg) {
  const m = MESSAGE_RE.exec(msg)
  if (!m) {
    return null
  }

  let delta = null
  if (m[5]) {
    const deltaMatch = /([+-]\d+)/.exec(m[5])
    if (deltaMatch) {
      delta = parseInt(deltaMatch[1], 10)
    }
  }

  return buildEdit(channel, { page: m[1], flag: m[2], url: m[3], user: m[4], delta, comment: m[6] })
}

// The URL must be a complete article or diff URL on this channel's wiki.
function isChannelUrl(channel, url) {
  return URL_TAIL.test(url) && new URL(url).hostname === channel.replace('#', '') + '.org'
}

// Recovers a cut-off line. The comment is always lost, so it is null. The delta
// is kept only when it is complete.
function parseCutMessage(channel, msg) {
  const m = STRICT.exec(msg)
  if (!m) {
    return null
  }

  const [, page, flag, url, user, rest] = m
  if (!isChannelUrl(channel, url) || !/^[!NMB]*$/.test(flag)) {
    return null
  }

  const tail = TAIL_DELTA.exec(rest)
  if (!tail && !isTailPrefix(rest)) {
    return null
  }

  const delta = tail ? parseInt(tail[1], 10) : null
  return buildEdit(channel, { page, flag, url, user, delta, comment: null })
}

function parseMessage(channel, msg) {
  return parseFullMessage(channel, msg) || parseCutMessage(channel, msg)
}

class WikiChanges {
  constructor(opts = {}) {
    if (!Array.isArray(opts.channels) || opts.channels.length === 0) {
      throw new Error('WikiChanges requires a non-empty channels array')
    }
    this.channels = opts.channels
    this.ircNickname = opts.ircNickname || 'wikichanges-' + os.hostname()
  }

  listen(callback) {
    this.client = new irc.Client('irc.wikimedia.org', this.ircNickname, {
      channels: this.channels,
      floodProtection: true
    })

    this.client.addListener('message', (from, to, msg) => {
      const edit = parseMessage(to, msg)
      if (edit) {
        callback(edit)
      }
    })

    this.client.addListener('error', (msg) => {
      console.log('irc error: ', msg)
    })
  }
}

module.exports = {
  WikiChanges,
  parseMessage,
  langFromChannel,
  channelForLang
}
