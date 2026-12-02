const Mastodon = require('mastodon')
const { createAuthenticatedAgent } = require('./bluesky-client')

const CHAT_API = 'https://api.bsky.chat/xrpc'

// Logs in and finds the existing conversation with the alert recipient (one
// must already exist: the API cannot start one). Throws when either fails.
async function openRecipientConvo(account) {
  const agent = await createAuthenticatedAgent(account.bluesky)
  const accessJwt = agent.session.accessJwt

  // Get conversation - chat API is at api.bsky.chat
  const convoResponse = await fetch(`${CHAT_API}/chat.bsky.convo.listConvos?limit=100`, {
    headers: {
      'Authorization': `Bearer ${accessJwt}`
    }
  })
  const convosData = await convoResponse.json()
  if (!convoResponse.ok || convosData.error) {
    throw new Error(`Failed to list Bluesky conversations: ${convosData.error || convoResponse.status}`)
  }

  const recipient = account.pii_alerts && account.pii_alerts.bluesky_recipient
  const convo = convosData.convos.find(c => c.members.some(m => m.handle === recipient))
  if (!convo) throw new Error(`No existing Bluesky conversation with ${recipient}`)
  return { accessJwt, convo }
}

/**
 * Send a DM via Bluesky
 * Uses api.bsky.chat service directly (not routed through bsky.social PDS)
 * Never throws: failures are logged, the bot keeps running.
 *
 * @param {Object} account - Account config (bluesky credentials, pii_alerts.bluesky_recipient)
 * @param {string} text - Message text
 * @param {Array} [facets] - Optional Bluesky facets (clickable links)
 * @returns {Promise<boolean>} true only when sendMessage returned a 2xx response;
 *   false when the recipient is not configured, listConvos fails, no conversation
 *   exists, sendMessage is non-2xx, or anything throws
 */
async function sendBlueskyDm(account, text, facets) {
  if (!account.pii_alerts?.bluesky_recipient) return false

  try {
    const { accessJwt, convo } = await openRecipientConvo(account)

    // Send message - chat API is at api.bsky.chat
    const sendResponse = await fetch(`${CHAT_API}/chat.bsky.convo.sendMessage`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessJwt}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        convoId: convo.id,
        message: {
          text,
          facets
        }
      })
    })

    if (!sendResponse.ok) {
      console.error('Bluesky alert send failed with HTTP', sendResponse.status)
      return false
    }

    console.log('✓ Bluesky alert sent')
    return true
  } catch (error) {
    console.error('Bluesky alert failed:', error.message)
    return false
  }
}

/**
 * Every message in the alert conversation, oldest page last. Used by the
 * backfill (sfedits#47) to find the PII alerts: the only record of edits the
 * bot refused before data/edit-outcomes.jsonl existed. Throws on any failure,
 * because a partial history would let a refused edit through.
 */
async function listBlueskyDmMessages(account, maxPages = 500) {
  const { accessJwt, convo } = await openRecipientConvo(account)
  const messages = []
  let cursor = null
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`${CHAT_API}/chat.bsky.convo.getMessages`)
    url.searchParams.set('convoId', convo.id)
    url.searchParams.set('limit', '100')
    if (cursor) url.searchParams.set('cursor', cursor)
    const response = await fetch(url, { headers: { 'Authorization': `Bearer ${accessJwt}` } })
    if (!response.ok) throw new Error(`Bluesky getMessages returned ${response.status}`)
    const data = await response.json()
    messages.push(...(data.messages || []))
    cursor = data.cursor
    if (!cursor) return messages
  }
  throw new Error(`Bluesky DM history longer than ${maxPages} pages`)
}

/**
 * Send a DM via Mastodon (a direct-visibility post mentioning the recipient)
 * Never throws: failures are logged, the bot keeps running.
 *
 * @param {Object} account - Account config (mastodon credentials, pii_alerts.mastodon_recipient)
 * @param {string} text - Message text
 * @returns {Promise<boolean>} true only when the status was created (the response data has an id)
 */
async function sendMastodonDm(account, text) {
  if (!account.pii_alerts?.mastodon_recipient) return false

  try {
    const M = new Mastodon({
      access_token: account.mastodon.access_token,
      api_url: account.mastodon.instance + '/api/v1/'
    })

    // Verified in node_modules/mastodon/lib/mastodon.js (v1.2.2): M.post rejects on
    // transport errors and on JSON bodies with `error`/`errors` (HTTP 4xx with a Mastodon
    // error body), but RESOLVES with { data, resp } for any other response, including a
    // bare 500 with an empty body. So "created" is checked by the presence of a status id.
    const result = await M.post('statuses', {
      status: `@${account.pii_alerts.mastodon_recipient} ${text}`,
      visibility: 'direct'
    })

    if (!result?.data?.id) {
      console.error('Mastodon alert failed: response had no status id')
      return false
    }

    console.log('✓ Mastodon alert sent')
    return true
  } catch (error) {
    console.error('Mastodon alert failed:', error.message)
    return false
  }
}

module.exports = { sendBlueskyDm, sendMastodonDm, listBlueskyDmMessages }
