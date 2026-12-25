import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseJSONBlock, tryFindInText, parseInitialData, extractText,
  channelHandlePath, parseCountText, continuationTokenOf,
  selectedTabContent, vidFromRenderer, vidFromLockup, collectItemVideos, sectionHeaderText,
  extractChannelHeader, extractChannelPlaylists,
} from '../src/core/DataExtractor.ts'

// ---- parseJSONBlock: the hand-rolled brace matcher every feed depends on ----

test('parseJSONBlock: plain object', () => {
  assert.deepEqual(parseJSONBlock('{"a":1}', 0), { a: 1 })
})

test('parseJSONBlock: nested braces', () => {
  assert.deepEqual(parseJSONBlock('{"a":{"b":{"c":2}}}', 0), { a: { b: { c: 2 } } })
})

test('parseJSONBlock: braces inside a string are not counted', () => {
  assert.deepEqual(parseJSONBlock('{"a":"}{}{"}', 0), { a: '}{}{' })
})

test('parseJSONBlock: escaped quote inside a string', () => {
  assert.deepEqual(parseJSONBlock('{"a":"say \\"hi\\""}', 0), { a: 'say "hi"' })
})

test('parseJSONBlock: literal backslash right before the closing quote', () => {
  // The bug that was fixed: a naive `text[i-1] !== "\\"` check misreads this as an
  // escaped quote, never closes the string, and returns null.
  assert.deepEqual(parseJSONBlock('{"a":"C:\\\\"}', 0), { a: 'C:\\' })
})

test('parseJSONBlock: trailing content after the object is ignored', () => {
  assert.deepEqual(parseJSONBlock('{"a":1};window.x=2', 0), { a: 1 })
})

test('parseJSONBlock: unterminated object returns null', () => {
  assert.equal(parseJSONBlock('{"a":1', 0), null)
})

test('parseJSONBlock: apostrophe inside a double-quoted string', () => {
  assert.deepEqual(parseJSONBlock('{"t":"Don\'t stop"}', 0), { t: "Don't stop" })
})

// ---- tryFindInText / parseInitialData ----

test('tryFindInText: finds window.X = {...}', () => {
  assert.deepEqual(tryFindInText('window.ytInitialData = {"a":1};', 'ytInitialData'), { a: 1 })
})

test('tryFindInText: finds var X = {...}', () => {
  assert.deepEqual(tryFindInText('var ytInitialData = {"a":2};', 'ytInitialData'), { a: 2 })
})

test('tryFindInText: absent name returns null', () => {
  assert.equal(tryFindInText('nothing here', 'ytInitialData'), null)
})

test('parseInitialData: real-world shape with a title containing braces', () => {
  const html = '<script>window.ytInitialData = {"t":"a } b { c"};</script>'
  assert.deepEqual(parseInitialData(html), { t: 'a } b { c' })
})

// ---- channelHandlePath: the fix for the broken channel link ----

test('channelHandlePath: absolute vanity URL becomes a path', () => {
  assert.equal(channelHandlePath('http://www.youtube.com/@Name'), '/@Name')
})

test('channelHandlePath: https and no www', () => {
  assert.equal(channelHandlePath('https://youtube.com/@Name'), '/@Name')
})

test('channelHandlePath: already a path is unchanged', () => {
  assert.equal(channelHandlePath('/@Name'), '/@Name')
})

test('channelHandlePath: non-strings are empty', () => {
  assert.equal(channelHandlePath(undefined), '')
  assert.equal(channelHandlePath(null), '')
  assert.equal(channelHandlePath(''), '')
  assert.equal(channelHandlePath(42), '')
})

// ---- parseCountText ----

test('parseCountText: plain integers', () => {
  assert.equal(parseCountText('42'), '42')
  assert.equal(parseCountText('1,234'), '1.2K')
})

test('parseCountText: abbreviations round-trip', () => {
  assert.equal(parseCountText('1.2K'), '1.2K')
  assert.equal(parseCountText('3M'), '3M')
})

test('parseCountText: junk is empty', () => {
  assert.equal(parseCountText(''), '')
  assert.equal(parseCountText('no digits'), '')
})

// ---- continuationTokenOf: both shapes, the playlist paging fix ----

test('continuationTokenOf: classic renderer shape', () => {
  const node = { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'AAA' } } } }
  assert.equal(continuationTokenOf(node), 'AAA')
})

test('continuationTokenOf: modern viewModel shape (double-nested)', () => {
  const node = { continuationItemViewModel: { continuationCommand: { innertubeCommand: { continuationCommand: { token: 'BBB' } } } } }
  assert.equal(continuationTokenOf(node), 'BBB')
})

test('continuationTokenOf: button fallback shape', () => {
  const node = { continuationItemRenderer: { button: { buttonRenderer: { command: { continuationCommand: { token: 'CCC' } } } } } }
  assert.equal(continuationTokenOf(node), 'CCC')
})

test('continuationTokenOf: nothing there', () => {
  assert.equal(continuationTokenOf(null), null)
  assert.equal(continuationTokenOf({}), null)
  assert.equal(continuationTokenOf({ continuationItemRenderer: {} }), null)
})

// ---- selectedTabContent: the channel-page pagination fix ----

test('selectedTabContent: prefers the selected tab, not tabs[0]', () => {
  const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [
    { tabRenderer: { selected: false, content: { home: true } } },
    { tabRenderer: { selected: true, content: { videos: true } } },
  ] } } }
  assert.deepEqual(selectedTabContent(data), { videos: true })
})

test('selectedTabContent: falls back to tabs[0] when none marked selected', () => {
  const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [
    { tabRenderer: { content: { first: true } } },
  ] } } }
  assert.deepEqual(selectedTabContent(data), { first: true })
})

test('selectedTabContent: missing structure is null, not a throw', () => {
  assert.equal(selectedTabContent({}), null)
  assert.equal(selectedTabContent(null), null)
})

// ---- extractText / nodeText ----

test('extractText: handles the shapes YouTube actually uses', () => {
  assert.equal(extractText('plain'), 'plain')
  assert.equal(extractText({ simpleText: 'simple' }), 'simple')
  assert.equal(extractText({ content: 'content' }), 'content')
  assert.equal(extractText({ runs: [{ text: 'run' }] }), 'run')
  assert.equal(extractText(null), '')
  assert.equal(extractText(undefined), '')
})

test('extractText: joins every run', () => {
  // Was runs[0] only, which truncated any text YouTube split at a formatting boundary.
  assert.equal(extractText({ runs: [{ text: 'a' }, { text: 'b' }] }), 'ab')
})

// ---- vidFromRenderer ----

test('vidFromRenderer: maps a normal videoRenderer', () => {
  const v = vidFromRenderer({
    videoId: 'abc12345678',
    title: { runs: [{ text: 'Title' }] },
    ownerText: { runs: [{ text: 'Chan', navigationEndpoint: { browseEndpoint: { browseId: 'UC1' } } }] },
    viewCountText: { simpleText: '1.2M views' },
    publishedTimeText: { simpleText: '2 days ago' },
    lengthText: { simpleText: '10:30' },
  })
  assert.equal(v?.id, 'abc12345678')
  assert.equal(v?.title, 'Title')
  assert.equal(v?.channel, 'Chan')
  assert.equal(v?.channelId, 'UC1')
  assert.equal(v?.url, '/watch?v=abc12345678')
  assert.equal(v?.duration, '10:30')
})

test('vidFromRenderer: no videoId is null', () => {
  assert.equal(vidFromRenderer({}), null)
  assert.equal(vidFromRenderer(null), null)
})

test('vidFromRenderer: live badge detected', () => {
  const v = vidFromRenderer({
    videoId: 'x', title: { runs: [{ text: 'T' }] },
    badges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' } }],
  })
  assert.equal(v?.live, true)
})

// ---- vidFromLockup ----

test('vidFromLockup: requires contentId and metadata', () => {
  assert.equal(vidFromLockup({}), null)
  assert.equal(vidFromLockup({ contentId: 'x' }), null)
})

// Feeds and search mix playlists in with the videos, in the same lockup. Opening one as
// /watch?v=<playlist id> got YouTube's "This video is unavailable" (#69).
test('vidFromLockup: a playlist or podcast opens as a playlist', () => {
  for (const contentType of ['LOCKUP_CONTENT_TYPE_PLAYLIST', 'LOCKUP_CONTENT_TYPE_PODCAST', 'LOCKUP_CONTENT_TYPE_COURSE']) {
    const v = vidFromLockup({
      contentId: 'PLHD44KRu8Ods', contentType,
      metadata: { lockupMetadataViewModel: { title: { content: 'lofi' } } },
    })
    assert.equal(v?.url, '/playlist?list=PLHD44KRu8Ods')
  }
})

test('a mix opens on its first video, as it has no playlist page', () => {
  const mix = {
    contentId: 'RDfJ9rUzIMcZQ', contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
    metadata: { lockupMetadataViewModel: { title: { content: 'Mix' } } },
    rendererContext: { commandContext: { onTap: { innertubeCommand: { watchEndpoint: { videoId: 'fJ9rUzIMcZQ', playlistId: 'RDfJ9rUzIMcZQ' } } } } },
  }
  const url = '/watch?v=fJ9rUzIMcZQ&list=RDfJ9rUzIMcZQ'
  assert.equal(vidFromLockup(mix)?.url, url)
  const feed = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [
    { richItemRenderer: { content: { lockupViewModel: mix } } },
  ] } } } }] } } }
  assert.equal(extractChannelPlaylists(feed)[0]?.url, url)
})

test('vidFromLockup: pulls title, channel, views, published', () => {
  const v = vidFromLockup({
    contentId: 'vid1',
    metadata: { lockupMetadataViewModel: {
      title: { content: 'Lockup Title' },
      metadata: { contentMetadataViewModel: { metadataRows: [
        { metadataParts: [{ text: { content: 'Creator' } }] },
        { metadataParts: [{ text: { content: '379K views • 3 days ago' } }] },
      ] } },
    } },
  })
  assert.equal(v?.title, 'Lockup Title')
  assert.equal(v?.channel, 'Creator')
  assert.equal(v?.views, '379K views')
  assert.equal(v?.published, '3 days ago')
})

// The current shape: a bare number behind an eye icon, and a label on every part but the channel.
const views = (content: string, accessibilityLabel: string) => ({ text: { content }, accessibilityLabel, leadingIcon: {} })
const date = (content: string, accessibilityLabel: string) => ({ text: { content }, accessibilityLabel })
const lockup = (rows: any[][], overlays: any[] = []) => vidFromLockup({
  contentId: 'vid1',
  contentImage: { thumbnailViewModel: { overlays } },
  metadata: { lockupMetadataViewModel: {
    title: { content: 'T' },
    metadata: { contentMetadataViewModel: { metadataRows: rows.map((metadataParts) => ({ metadataParts })) } },
  } },
})!

test('vidFromLockup: views without the word "views"', () => {
  const v = lockup([[{ text: { content: 'Creator' } }], [views('698K', '698 thousand views'), date('10d ago', '10 days ago')]])
  assert.deepEqual([v.channel, v.views, v.published], ['Creator', '698K views', '10d ago'])
  // A channel's own videos carry no channel, and the count is not one.
  const own = lockup([[views('3,4 Mio.', '3,4 Millionen Aufrufe'), date('vor 3 Wochen', 'vor 3 Wochen')]])
  assert.deepEqual([own.channel, own.views, own.published], ['', '3,4 Mio. views', 'vor 3 Wochen'])
})

test('vidFromLockup: a channel whose name looks like a date or a count is still the channel', () => {
  for (const name of ['Chicago Tribune', 'The View', 'Review Brah', 'TODAY', 'Streamed Sports']) {
    assert.equal(lockup([[{ text: { content: name } }], [{ text: { content: '5K views' } }, { text: { content: '2 days ago' } }]]).channel, name)
  }
})

test('extractChannelHeader: splits the subscriber and video counts YouTube runs together', () => {
  const header = (text: any) => extractChannelHeader({
    metadata: { channelMetadataRenderer: { externalId: 'UC1', title: 'Creator' } },
    header: { pageHeaderRenderer: { content: { pageHeaderViewModel: { metadata: { contentMetadataViewModel: {
      metadataRows: [{ metadataParts: [{ text: { content: '@creator' } }, { text, leadingIcon: {} }] }],
    } } } } } },
  })!
  const both = header({ content: '15.8M505', attachmentRuns: [{ startIndex: 5 }] })
  assert.deepEqual([both.subscribers, both.videoCount], ['15.8M subscribers', '505 videos'])
  assert.deepEqual([header({ content: '1' }).subscribers, header({ content: '1' }).videoCount], ['1 subscriber', ''])
})

test('vidFromLockup: live comes from the thumbnail badge', () => {
  const badge = { thumbnailBadgeViewModel: { text: 'LIVE', badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE' } }
  const v = lockup([[date('52 watching', '52 watching')]], [{ thumbnailBottomOverlayViewModel: { badges: [badge] } }])
  assert.deepEqual([v.live, v.channel, v.views, v.published], [true, '', '52 watching', ''])
})

// ---- reel shelves: every item flagged short, so /history can bundle them ----

test('collectItemVideos: reel shelf items are flagged as shorts', () => {
  const out: any[] = []
  collectItemVideos({
    reelShelfRenderer: {
      items: [
        { reelItemRenderer: { videoId: 'aaaaaaaaaaa', headline: { simpleText: 'S1' } } },
        { shortsLockupViewModel: { onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: 'bbbbbbbbbbb' } } } } },
      ],
    },
  }, out, new Set())
  assert.equal(out.length, 2)
  assert.ok(out.every((v) => v.short === true))
})

test('collectItemVideos: a plain video is not flagged short', () => {
  const out: any[] = []
  collectItemVideos({ videoRenderer: { videoId: 'ccccccccccc', title: { runs: [{ text: 'V' }] } } }, out, new Set())
  assert.equal(out[0].short, undefined)
})

// ---- history date separators come off the section header, not the videos ----

test('sectionHeaderText: reads both header shapes', () => {
  assert.equal(sectionHeaderText({ header: { itemSectionHeaderRenderer: { title: { runs: [{ text: 'Today' }] } } } }), 'Today')
  assert.equal(sectionHeaderText({ header: { itemSectionHeaderViewModel: { headline: { content: 'Yesterday' } } } }), 'Yesterday')
  assert.equal(sectionHeaderText({}), '')
})

test('collectItemVideos: stamps the section label as watchedOn', () => {
  const out: any[] = []
  collectItemVideos({
    itemSectionRenderer: {
      header: { itemSectionHeaderRenderer: { title: { simpleText: 'Mar 5, 2026' } } },
      contents: [{ videoRenderer: { videoId: 'ddddddddddd', title: { runs: [{ text: 'V' }] } } }],
    },
  }, out, new Set())
  assert.equal(out[0].watchedOn, 'Mar 5, 2026')
})
