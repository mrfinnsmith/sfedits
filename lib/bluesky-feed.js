// The bot's public Bluesky feed, read from the public AppView with no login.
// Used by scripts/backfill-edits.js (to load the table) and by
// scripts/backfill-unposted.js (to find edits posted on Bluesky but missing
// from the table, sfedits#47).

const FEED_URL = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed'

// One page (up to 100 items) of the feed, newest first. Throws on a non-2xx.
async function fetchFeedPage(actor, cursor = null) {
  const url = new URL(FEED_URL)
  url.searchParams.set('actor', actor)
  url.searchParams.set('limit', '100')
  if (cursor) url.searchParams.set('cursor', cursor)

  const response = await fetch(url.toString())
  if (!response.ok) {
    throw new Error(`Failed to fetch feed page: ${response.status} ${response.statusText}`)
  }
  const data = await response.json()
  return { feed: data.feed || [], cursor: data.cursor || null }
}

// Every feed item for actor, newest first. Throws on a non-2xx page, and when
// the feed is longer than maxPages, so a caller never mistakes a cut-off feed
// for the whole history.
async function fetchAuthorFeed(actor, maxPages = 200) {
  const items = []
  let cursor = null
  for (let page = 0; page < maxPages; page++) {
    const data = await fetchFeedPage(actor, cursor)
    if (data.feed.length === 0) return items
    items.push(...data.feed)
    cursor = data.cursor
    if (!cursor) return items
  }
  throw new Error(`Bluesky feed for ${actor} is longer than ${maxPages} pages`)
}

// The 100 most recent feed items, for the missed-edit checker (sfedits#47).
async function fetchRecentFeed(actor) {
  return (await fetchFeedPage(actor)).feed
}

module.exports = { fetchAuthorFeed, fetchRecentFeed }
