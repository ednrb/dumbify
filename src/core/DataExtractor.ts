import type { Video, Channel } from '../types'

// Extraction tracing fires dozens of times per page load, so it stays off unless
// explicitly asked for: run `localStorage['dumbify:debug'] = '1'` on youtube.com and
// reload.
export const DEBUG = (() => {
  try { return localStorage.getItem('dumbify:debug') === '1' } catch { return false }
})()

function log(...args: unknown[]) {
  if (DEBUG) console.log('[Dumbify]', ...args)
}

export function parseJSONBlock(text: string, start: number): any {
  let depth = 0, inStr = false, strChar = '', esc = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (esc) { esc = false; continue }
    if (c === '\\') { esc = true; continue }
    if (!inStr && (c === '"' || c === "'")) { inStr = true; strChar = c; continue }
    if (inStr && c === strChar) { inStr = false; strChar = ''; continue }
    if (inStr) continue
    if (c === '}') depth--
    if (c === '{') depth++
    if (depth < 0) return null
    if (c === '}' && depth === 0) return JSON.parse(text.slice(start, i + 1))
  }
  return null
}

export function tryFindInText(text: string, name: string): any {
  const idx = text.indexOf(name)
  if (idx === -1) return null
  for (const m of [`${name}=`, `${name} = `]) {
    const from = text.indexOf(m, idx)
    if (from === -1) continue
    try { const d = parseJSONBlock(text, from + m.length); if (d) return d } catch {}
  }
  return null
}

// The page's inline scripts never change for a given document, but the same blob was
// being re-scanned and re-JSON.parsed 2-4x per load (extractPageError, extractWatchData
// and extractCommentsFromPage each pulled it fresh) - megabytes of parsing per repeat.
// Keyed on href so YouTube's own SPA navigation can't serve stale data, and only hits
// are cached: a miss may just mean the script hasn't landed yet.
const scriptCache = new Map<string, any>()

function extractFromScripts(name: string): any {
  const cached = scriptCache.get(name)
  if (cached) return cached
  for (const s of document.querySelectorAll('script')) {
    if (s.src) continue
    const d = tryFindInText(s.textContent ?? '', name)
    if (d) { scriptCache.set(name, d); return d }
  }
  return null
}

// Cached for the same reason as extractFromScripts, and more urgently: callInnerTube
// runs this on every API call (every comment page, like, subscribe, playlist edit) and
// each run regex-scans every inline script on the page.
let cfgCache: any = null
let cfgCacheHref = ''

function tryFindYTCfg(): any {
  if (cfgCacheHref === location.href && cfgCache) return cfgCache
  const cfg = findYTCfg()
  if (cfg) { cfgCache = cfg; cfgCacheHref = location.href }
  return cfg
}

function findYTCfg(): any {
  for (const s of document.querySelectorAll('script')) {
    const t = s.textContent ?? ''
    for (let i = t.indexOf('ytcfg.set({'); i !== -1; i = t.indexOf('ytcfg.set({', i + 1)) {
      try { const d = parseJSONBlock(t, i + 'ytcfg.set('.length); if (d?.INNERTUBE_API_KEY) return d } catch {}
    }
  }
  return null
}

async function sapisidAuthHeader(): Promise<string | null> {
  try {
    const cookies = document.cookie.split(';')
    const get = (n: string) => {
      const c = cookies.find((x) => x.trim().startsWith(`${n}=`))
      return c ? c.trim().slice(n.length + 1) : null
    }
    const sid = get('SAPISID') ?? get('__Secure-3PAPISID')
    if (!sid) return null
    const ts = Math.floor(Date.now() / 1000)
    const msg = `${ts} ${sid} https://www.youtube.com`
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(msg))
    const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
    return `SAPISIDHASH ${ts}_${hex}`
  } catch {
    return null
  }
}

async function callInnerTube(endpoint: string, body: any): Promise<any> {
  try {
    let cfg = tryFindYTCfg()
    if (!cfg) {
      cfg = await chrome.runtime.sendMessage({ type: 'GET_YT_CFG' })
    }
    if (!cfg?.INNERTUBE_API_KEY) return null

    // Use full context from ytcfg if available, otherwise build minimal context
    const context = cfg.INNERTUBE_CONTEXT || {
      client: {
        clientName: cfg.INNERTUBE_CLIENT_NAME || 'WEB',
        clientVersion: cfg.INNERTUBE_CLIENT_VERSION || '2.20250101',
        hl: 'en', gl: 'US',
      },
    }

    const auth = await sapisidAuthHeader()
    const res = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?key=${cfg.INNERTUBE_API_KEY}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Youtube-Client-Name': cfg.INNERTUBE_CLIENT_NAME === 'WEB' ? '1' : '2',
        'X-Youtube-Client-Version': cfg.INNERTUBE_CLIENT_VERSION || '2.20250101',
        'X-Goog-AuthUser': '0',
        ...(auth ? { Authorization: auth } : {}),
        ...(cfg.VISITOR_DATA ? { 'X-Goog-Visitor-Id': cfg.VISITOR_DATA } : {}),
        ...(cfg.ID_TOKEN ? { 'X-Youtube-Identity-Token': cfg.ID_TOKEN } : {}),
      },
      body: JSON.stringify({ context, ...body }),
      credentials: 'include',
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      log(`callInnerTube ${endpoint} HTTP ${res.status}: ${text.slice(0, 300)}`)
      return null
    }
    return await res.json()
  } catch { return null }
}

export function vidFromRenderer(r: any): Video | null {
  if (!r?.videoId) return null
  const overlayDur = r.thumbnailOverlays?.find(
    (o: any) => o?.thumbnailOverlayTimeStatusRenderer?.text
  )?.thumbnailOverlayTimeStatusRenderer?.text?.simpleText
  return {
    id: r.videoId,
    title: r.title?.runs?.[0]?.text ?? '',
    channel: r.ownerText?.runs?.[0]?.text ?? r.shortBylineText?.runs?.[0]?.text ?? '',
    channelId: r.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId
      ?? r.shortBylineText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId ?? '',
    url: `/watch?v=${r.videoId}`,
    views: r.viewCountText?.simpleText ?? r.viewCountText?.runs?.map((x: any) => x.text).join('') ?? '',
    published: r.publishedTimeText?.simpleText ?? '',
    duration: r.lengthText?.simpleText ?? overlayDur ?? '',
    live: !!r.badges?.some((b: any) => b?.metadataBadgeRenderer?.style === 'BADGE_STYLE_TYPE_LIVE_NOW'),
  }
}

export function extractText(v: any): string {
  if (typeof v === 'string') return v
  if (!v || typeof v !== 'object') return ''
  if (typeof v.content === 'string') return v.content
  if (typeof v.text === 'string') return v.text
  // Every run, not just the first. YouTube splits text across runs whenever any part
  // carries formatting or a link, so reading runs[0] alone truncated channel names and
  // counts at the first formatting boundary.
  if (Array.isArray(v.runs)) return v.runs.map((r: any) => r?.text ?? '').join('')
  if (v.simpleText) return v.simpleText
  return ''
}

// Channel.handle has two producers: channelRenderer's `canonicalBaseUrl` is a path
// ("/@Name"), channelMetadataRenderer's `vanityChannelUrl` is absolute
// ("http://www.youtube.com/@Name"). Consumers build links by appending to the origin,
// so the absolute form produced "https://www.youtube.comhttp://www.youtube.com/@Name".
// Normalize to the path form at every site that reads vanityChannelUrl.
export function channelHandlePath(url: unknown): string {
  if (typeof url !== 'string' || !url) return ''
  if (url.startsWith('/')) return url
  // Anchored to a path boundary. The old regex stripped the prefix off any host merely
  // *starting* with youtube.com, so "https://www.youtube.comevil.com/@x" became
  // "evil.com/@x" - and consumers append that to "https://www.youtube.com", producing a
  // link to the entirely different host www.youtube.comevil.com. Anything that is not a
  // real youtube.com URL now yields no handle at all.
  const m = /^https?:\/\/(?:www\.)?youtube\.com(\/.*)$/i.exec(url)
  return m ? m[1] : ''
}

function channelFromRenderer(r: any): Channel | null {
  if (!r?.channelId) return null
  const name = extractText(r.title)
  if (!name) return null
  return {
    id: r.channelId,
    name,
    handle: r.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl ?? '',
    subscribers: extractText(r.subscriberCountText),
    videoCount: extractText(r.videoCountText),
    description: extractText(r.descriptionSnippet),
    verified: !!r.ownerBadges?.some((b: any) => b?.metadataBadgeRenderer?.tooltip === 'Verified'),
  }
}

export type SearchItem =
  | { kind: 'video'; video: Video }
  | { kind: 'channel'; channel: Channel }

function scanChannelRenderers(obj: any, depth = 0, maxDepth = 20, out: Channel[] = []): Channel[] {
  if (depth > maxDepth || typeof obj !== 'object' || obj === null) return out
  if (Array.isArray(obj)) {
    for (const item of obj) scanChannelRenderers(item, depth + 1, maxDepth, out)
    return out
  }
  const c = channelFromRenderer(obj.channelRenderer)
  if (c) out.push(c)
  for (const key of Object.keys(obj)) scanChannelRenderers(obj[key], depth + 1, maxDepth, out)
  return out
}

interface SearchItemSink {
  items: SearchItem[]
  seenVideos: Set<string>
  seenChannels: Set<string>
}

function newSearchItemSink(): SearchItemSink {
  return { items: [], seenVideos: new Set(), seenChannels: new Set() }
}

function collectSearchItem(item: any, sink: SearchItemSink) {
  if (item?.videoRenderer?.videoId) {
    const v = vidFromRenderer(item.videoRenderer)
    if (v && !sink.seenVideos.has(v.id)) { sink.seenVideos.add(v.id); sink.items.push({ kind: 'video', video: v }) }
  } else if (item?.channelRenderer?.channelId) {
    const c = channelFromRenderer(item.channelRenderer)
    if (c && !sink.seenChannels.has(c.id)) { sink.seenChannels.add(c.id); sink.items.push({ kind: 'channel', channel: c }) }
  } else if (item?.lockupViewModel?.contentId) {
    const v = vidFromLockup(item.lockupViewModel)
    if (v && !sink.seenVideos.has(v.id)) { sink.seenVideos.add(v.id); sink.items.push({ kind: 'video', video: v }) }
  }
}

function extractSearchItems(data: any): SearchItem[] {
  const sections = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
    ?.sectionListRenderer?.contents ?? []
  const sink = newSearchItemSink()

  for (const sec of sections) {
    for (const item of (sec?.itemSectionRenderer?.contents ?? [])) collectSearchItem(item, sink)
  }

  for (const c of scanChannelRenderers(data)) {
    if (!sink.seenChannels.has(c.id)) { sink.seenChannels.add(c.id); sink.items.push({ kind: 'channel', channel: c }) }
  }
  return sink.items
}

const counted = (n: string, noun: string) => `${n} ${noun}${n === '1' ? '' : 's'}`

export function extractChannelHeader(data: any): Channel | null {
  const meta = data?.metadata?.channelMetadataRenderer
  const h = data?.header?.c4TabbedHeaderRenderer
  const id = h?.channelId || meta?.externalId
  if (!id) return null

  let subscribers = extractText(h?.subscriberCountText)
  let videoCount = extractText(h?.videosCountText)
  const rows = data.header?.pageHeaderRenderer?.content?.pageHeaderViewModel
    ?.metadata?.contentMetadataViewModel?.metadataRows ?? []
  for (const part of rows.flatMap((row: any) => row.metadataParts ?? [])) {
    const t = part?.text?.content ?? ''
    if (part?.leadingIcon) {
      // "15.8M505": both counts in one string, with the second's icon marking the join.
      const join = part.text?.attachmentRuns?.[0]?.startIndex ?? t.length
      subscribers = counted(t.slice(0, join), 'subscriber')
      if (join < t.length) videoCount = counted(t.slice(join), 'video')
    } else if (/subscriber/i.test(t)) subscribers = t
    else if (/video/i.test(t)) videoCount = t
  }
  const sub = extractSubscriptionInfo(data, id)
  return {
    id,
    name: extractText(h?.title) || (meta?.title ?? ''),
    handle: channelHandlePath(meta?.vanityChannelUrl),
    subscribers,
    videoCount,
    description: meta?.description ?? '',
    verified: !!h?.badges?.some((b: any) => b?.metadataBadgeRenderer?.tooltip === 'Verified'),
    subscribed: sub?.subscribed,
    subParams: sub?.subParams,
    unsubParams: sub?.unsubParams,
  }
}

interface SubscriptionInfo {
  subscribed: boolean
  subParams: string
  unsubParams: string
  channelIds: string[]
}

// Confirmed live (2026-08-04) against a real, current channel header's ytInitialData:
// the not-yet-subscribed state is a `buttonViewModel` with a single-level-nested
// `onTap.innertubeCommand.subscribeEndpoint` (not double-nested) - matches the
// buttonViewModel branch below. The subscribeButtonViewModel/subscribeButtonRenderer
// branches (already-subscribed state, and the legacy renderer) were not independently
// re-verified this round (no signed-in/subscribed test session available), but match
// what was previously verified live before this code was extracted - see CLAUDE.md's
// documented subscribeButtonContent.subscribeState.subscribed / onTapCommand shape.
function extractSubscriptionInfo(data: any, channelId: string): SubscriptionInfo | null {
  const found: SubscriptionInfo[] = []
  const walk = (o: any, depth = 0): void => {
    if (depth > 20 || typeof o !== 'object' || o === null) return
    if (Array.isArray(o)) {
      for (const item of o) walk(item, depth + 1)
      return
    }
    let info: SubscriptionInfo | null = null
    const btn = o.subscribeButtonRenderer
    if (btn) {
      const subEp = btn.onSubscribeEndpoints?.[0]?.subscribeEndpoint ?? btn.subscribeEndpoint
      const unsubEp =
        btn.onUnsubscribeEndpoints?.[0]?.signalServiceEndpoint?.actions?.[0]?.unsubscribeEndpoint ??
        btn.onUnsubscribeEndpoints?.[0]?.unsubscribeEndpoint ??
        btn.unsubscribeEndpoint
      if (subEp?.params || unsubEp?.params) {
        info = {
          subscribed: btn.subscribed === true,
          subParams: subEp?.params ?? '',
          unsubParams: unsubEp?.params ?? '',
          channelIds: subEp?.channelIds ?? unsubEp?.channelIds ?? [],
        }
      }
    }
    const vm = o.subscribeButtonViewModel
    if (vm && !info) {
      const subContent = vm.subscribeButtonContent
      const unsubContent = vm.unsubscribeButtonContent
      const subEp = subContent?.onTapCommand?.innertubeCommand?.subscribeEndpoint
      // Confirmed live (2026-08-04) against a real, currently-subscribed channel:
      // unsubscribing shows a confirm dialog, so unsubscribeEndpoint is NOT a direct
      // sibling of unsubscribeButtonContent.onTapCommand.innertubeCommand (that path
      // doesn't exist) - it's nested inside that command's signalServiceEndpoint's
      // openPopupAction confirm dialog, on the dialog's own confirm button:
      // unsubContent.onTapCommand.innertubeCommand.signalServiceEndpoint.actions[0]
      //   .openPopupAction.popup.confirmDialogRenderer.confirmButton.buttonRenderer
      //   .serviceEndpoint.unsubscribeEndpoint
      const unsubEp =
        unsubContent?.onTapCommand?.innertubeCommand?.unsubscribeEndpoint ??
        unsubContent?.onTapCommand?.innertubeCommand?.signalServiceEndpoint?.actions?.[0]?.openPopupAction?.popup
          ?.confirmDialogRenderer?.confirmButton?.buttonRenderer?.serviceEndpoint?.unsubscribeEndpoint
      if (subEp || unsubEp) {
        // subscribeButtonContent/unsubscribeButtonContent's subscribeState.subscribed
        // booleans are NOT reliable live-state signals - confirmed live: both variants
        // shared the identical subscribeState.key while disagreeing on the "subscribed"
        // value (false vs true) for an account actually subscribed, meaning these are
        // static per-variant template defaults, not the resolved current state. Leave
        // `subscribed` false here; the caller falls back to reading the real DOM once
        // to determine the actual current state instead.
        info = {
          subscribed: false,
          subParams: subEp?.params ?? '',
          unsubParams: unsubEp?.params ?? '',
          channelIds: subEp?.channelIds ?? unsubEp?.channelIds ?? [],
        }
      }
    }
    const bv = o.buttonViewModel
    if (bv && !info) {
      const cmd = bv.onTap?.innertubeCommand
      const subEp = cmd?.subscribeEndpoint
      const unsubEp = cmd?.unsubscribeEndpoint
      if (subEp?.params || unsubEp?.params) {
        const title = extractText(bv.title)
        info = {
          subscribed: !!unsubEp || /subscribed/i.test(title),
          subParams: subEp?.params ?? '',
          unsubParams: unsubEp?.params ?? '',
          channelIds: subEp?.channelIds ?? unsubEp?.channelIds ?? [],
        }
      }
    }
    if (info) found.push(info)
    for (const key of Object.keys(o)) walk(o[key], depth + 1)
  }
  walk(data)
  if (!found.length) return null
  const own = found.filter((f) => f.channelIds.includes(channelId))
  const pool = own.length ? own : found
  return pool.find((f) => f.subParams && f.unsubParams) ?? pool.find((f) => f.subParams || f.unsubParams) ?? pool[0]
}

export async function setChannelSubscription(
  channelId: string,
  subscribe: boolean,
  params: string
): Promise<boolean> {
  const endpoint = subscribe ? 'subscription/subscribe' : 'subscription/unsubscribe'
  const data = await callInnerTube(endpoint, { channelIds: [channelId], params })
  if (!data || data.error) {
    log(`setChannelSubscription(${subscribe ? 'sub' : 'unsub'}) failed`,
      JSON.stringify(data?.error ?? null).slice(0, 200))
    return false
  }
  return true
}

const DURATION_RX = /^\d{1,3}:\d{2}(:\d{2})?$/

function findDurationText(node: any, depth = 0): string {
  if (depth > 14 || typeof node !== 'object' || node === null) return ''
  if (Array.isArray(node)) {
    for (const x of node) {
      const t = findDurationText(x, depth + 1)
      if (t) return t
    }
    return ''
  }
  if (typeof node.text === 'string' && DURATION_RX.test(node.text)) return node.text
  if (typeof node.simpleText === 'string' && DURATION_RX.test(node.simpleText)) return node.simpleText
  if (typeof node.content === 'string' && DURATION_RX.test(node.content)) return node.content
  for (const k of Object.keys(node)) {
    if (k === 'lockupMetadataViewModel' || k === 'title') continue
    const t = findDurationText(node[k], depth + 1)
    if (t) return t
  }
  return ''
}

function vidFromReel(r: any): Video | null {
  if (!r?.videoId) return null
  const a11y = r?.accessibility?.accessibilityData?.label ?? ''
  let duration = ''
  const m = a11y.match(/(\d+)\s+minutes?\s+(\d+)\s+seconds?/)
  if (m) {
    const total = Number(m[1]) * 60 + Number(m[2])
    duration = `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
  } else {
    const s = a11y.match(/(\d+)\s+seconds?/)
    if (s) duration = `0:${String(Number(s[1])).padStart(2, '0')}`
  }
  return {
    id: r.videoId,
    title: r.headline?.simpleText ?? r.title?.runs?.[0]?.text ?? '',
    channel: r.channelName?.simpleText ?? r.channelTitleText?.runs?.[0]?.text ?? '',
    channelId: r.channelNavigationEndpoint?.browseEndpoint?.browseId ?? '',
    url: `/watch?v=${r.videoId}`,
    views: r.viewCountText?.simpleText ?? '',
    published: '',
    duration,
    live: false,
    short: true,
  }
}

function vidFromShortsLockup(sl: any): Video | null {
  const videoId =
    sl?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId ??
    sl?.onTap?.innertubeCommand?.watchEndpoint?.videoId ??
    String(sl?.entityId ?? '').split('-').pop() ??
    ''
  if (!videoId || videoId.length !== 11) return null
  return {
    id: videoId,
    title:
      sl?.overlayMetadata?.primaryText?.content ??
      sl?.accessibilityText?.split(',')[0] ??
      '',
    channel: '',
    channelId: '',
    url: `/watch?v=${videoId}`,
    views: sl?.overlayMetadata?.secondaryText?.content ?? '',
    published: '',
    duration: '',
    live: false,
    short: true,
  }
}

// One lockup shape carries videos, playlists, podcasts and mixes, and only contentType
// says which. A mix (RD...) has no playlist page - YouTube calls it "unviewable" - so it
// opens on its first video.
const PLAYLIST_LOCKUP = /_(PLAYLIST|PODCAST|ALBUM|COURSE)$/

function lockupUrl(lockup: any): string {
  const id = lockup.contentId
  if (!PLAYLIST_LOCKUP.test(lockup.contentType ?? '')) return `/watch?v=${id}`
  const first = lockup.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId
  return id.startsWith('RD') && first ? `/watch?v=${first}&list=${id}` : `/playlist?list=${id}`
}

const VIEWS_TEXT = /^(no|[\d.,]+\s*[kmb]?\+?)\s*(views?|watching)$/i
const DATE_TEXT = /\d.*\bago$|^(premiered|streamed)\b.*\d|\d{1,2}, \d{4}$/i

export function vidFromLockup(lockup: any): Video | null {
  if (!lockup?.contentId || !lockup?.metadata?.lockupMetadataViewModel) return null

  const lmv = lockup.metadata.lockupMetadataViewModel
  const title = extractText(lmv.title?.content).trim()
  if (!title) return null

  const rows = lmv.metadata?.contentMetadataViewModel?.metadataRows ?? []
  let channel = '', views = '', published = ''

  // Real UC-id lives on the navigation endpoint behind the channel name run or the
  // avatar image, not on any field literally called "channelId" - confirmed live via
  // ytInitialData: lockupMetadataViewModel has no channelId field at all.
  let channelId = rows[0]?.metadataParts?.[0]?.text?.commandRuns?.[0]?.onTap
    ?.innertubeCommand?.browseEndpoint?.browseId ?? ''
  if (!channelId) {
    channelId = lmv.image?.decoratedAvatarViewModel?.rendererContext?.commandContext
      ?.onTap?.innertubeCommand?.browseEndpoint?.browseId ?? ''
  }

  const badges = (lockup.contentImage?.thumbnailViewModel?.overlays ?? [])
    .flatMap((o: any) => o?.thumbnailBottomOverlayViewModel?.badges ?? [])
    .map((b: any) => b?.thumbnailBadgeViewModel)
  const live = badges.some((b: any) => b?.badgeStyle === 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE')

  // Counts and dates carry an accessibilityLabel, and a view count an icon in place of the
  // word "views". The older shape has neither, so there the text itself has to match.
  for (const part of rows.flatMap((row: any) => row?.metadataParts ?? [])) {
    const t = extractText(part?.text)
    const bits = t.split('•').map((s) => s.trim()).filter(Boolean)
    const labelled = !!(part?.accessibilityLabel || part?.leadingIcon)
    if (part === rows[0]?.metadataParts?.[0] && !labelled
      && !bits.some((bit) => VIEWS_TEXT.test(bit) || DATE_TEXT.test(bit))) {
      channel = t
      continue
    }
    for (const bit of bits) {
      if (DATE_TEXT.test(bit)) published ||= bit
      else if (live || VIEWS_TEXT.test(bit)) views ||= bit
      else if (part.leadingIcon) views ||= counted(bit, 'view')
      else if (labelled) published ||= bit
    }
  }

  const duration = badges.map(extractText).find(Boolean) ?? findDurationText(lockup)

  return {
    id: lockup.contentId,
    title,
    channel,
    channelId,
    url: lockupUrl(lockup),
    views,
    published,
    duration,
    live,
  }
}

// Only the selected tab carries `content`; the rest are lazily loaded and have none.
// Hardcoding tabs[0] worked on the home feed (one tab) but not on /channel/<id>/videos,
// where tabs[0] is Home: the feed fell through to a fallback extractor and the
// continuation token was never found, so channel pages loaded one page and could not
// scroll-load. extractChannelPlaylists already worked around this on its own; this is
// the same rule for every caller.
export function selectedTabContent(data: any): any {
  const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs ?? []
  const tab = tabs.find((t: any) => t?.tabRenderer?.selected) ?? tabs[0]
  return tab?.tabRenderer?.content ?? null
}

// History's date separators ("Today", "Yesterday", "Mar 5, 2026") live on the section
// header, not on the videos - a history row's publishedTimeText is the upload date, which
// is a different thing entirely. Stamping the section label onto its own videos is the
// only way the feed can group by when you watched them.
export function sectionHeaderText(sec: any): string {
  const h = sec?.header
  if (!h || typeof h !== 'object') return ''
  const inner = h.itemSectionHeaderRenderer ?? h.itemSectionHeaderViewModel ?? h[Object.keys(h)[0]] ?? {}
  return extractText(inner.title ?? inner.headline ?? inner.primaryText).trim()
}

function stampSection(out: Video[], start: number, label: string) {
  if (!label) return
  for (let i = start; i < out.length; i++) out[i].watchedOn = label
}

export function collectItemVideos(item: any, out: Video[], seen: Set<string>) {
  if (!item || typeof item !== 'object') return
  if (isContinuationItem(item)) return
  let node: any = item
  if (item.richItemRenderer) node = item.richItemRenderer.content ?? item.richItemRenderer
  else if (item.richSectionRenderer?.content) {
    const inner = item.richSectionRenderer.content
    if (inner.richGridRenderer) {
      for (const sub of inner.richGridRenderer.contents ?? []) collectItemVideos(sub, out, seen)
      return
    }
    node = inner
  }
  else if (item.itemSectionRenderer?.contents) {
    const start = out.length
    for (const sub of item.itemSectionRenderer.contents) collectItemVideos(sub, out, seen)
    stampSection(out, start, sectionHeaderText(item.itemSectionRenderer))
    return
  }
  else if (item.reelShelfRenderer?.items) {
    // Everything in a reel shelf is a Short, whatever renderer shape it arrives in -
    // the flag is what lets /history bundle them instead of listing them one by one.
    const start = out.length
    for (const sub of item.reelShelfRenderer.items) collectItemVideos(sub, out, seen)
    for (let i = start; i < out.length; i++) out[i].short = true
    return
  }
  else {
    const nested = item.playlistVideoListRenderer?.contents ?? item.gridRenderer?.items ?? item.richGridRenderer?.contents
    if (nested) { for (const sub of nested) collectItemVideos(sub, out, seen); return }
  }
  if (node && typeof node === 'object') {
    const v = node.lockupViewModel ? vidFromLockup(node.lockupViewModel)
      : node.reelItemRenderer ? vidFromReel(node.reelItemRenderer)
      : vidFromShortsLockup(node.shortsLockupViewModel ?? node.shortsLockupViewModelV2)
        ?? vidFromRenderer(node.videoRenderer ?? node.gridVideoRenderer ?? node.compactVideoRenderer
          ?? node.playlistVideoRenderer ?? node.movieRenderer ?? node.watchCardCompactVideoRenderer)
    if (v && !seen.has(v.id)) { seen.add(v.id); out.push(v) }
  }
}

function extractFromData(data: any): Video[] {
  const content = selectedTabContent(data)
    ?? data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
  const out: Video[] = []
  const seen = new Set<string>()
  for (const item of content?.sectionListRenderer?.contents ?? content?.richGridRenderer?.contents ?? []) {
    collectItemVideos(item, out, seen)
  }
  return out.length ? out : findVideoRenderers(data)
}

const VIDEO_RENDERER_KEYS = ['videoRenderer', 'compactVideoRenderer', 'gridVideoRenderer',
  'reelItemRenderer', 'playlistVideoRenderer', 'movieRenderer', 'showRenderer',
  'cardVideoRenderer', 'shortVideoRenderer']

// Last-resort deep scan. It used to `return` the first non-empty subtree, so a page with
// two sibling shelves only ever yielded the first, and an object holding a renderer
// yielded exactly one video. Now it walks the whole object and dedupes by id.
function findVideoRenderers(obj: any, depth = 0, maxDepth = 20, out: Video[] = [], seen = new Set<string>()): Video[] {
  if (depth > maxDepth || typeof obj !== 'object' || obj === null) return out
  if (Array.isArray(obj)) {
    for (const item of obj) findVideoRenderers(item, depth + 1, maxDepth, out, seen)
    return out
  }
  const push = (v: Video | null) => {
    if (v && !seen.has(v.id)) { seen.add(v.id); out.push(v) }
  }
  for (const key of VIDEO_RENDERER_KEYS) {
    if (obj[key]?.videoId) push(vidFromRenderer(obj[key]))
  }
  if (obj.lockupViewModel?.contentId) push(vidFromLockup(obj.lockupViewModel))
  if (obj.videoId && typeof obj.videoId === 'string' && obj.title && (obj.lengthText || obj.viewCountText || obj.publishedTimeText)) {
    push(vidFromRenderer(obj))
  }
  for (const key of Object.keys(obj)) findVideoRenderers(obj[key], depth + 1, maxDepth, out, seen)
  return out
}

// YouTube ships two shapes for "there is more after this". The classic
// continuationItemRenderer, and - on modern playlist pages - continuationItemViewModel,
// whose token sits one level deeper, under its own nested continuationCommand.
//
// Knowing only the first shape is what broke playlist paging: a playlist's real
// continuation went unseen, so the scan below ran on and latched onto whatever other
// continuationItemRenderer the page happened to carry (a related-videos shelf). The
// sidebar then paged *that* feed - a "Load more" that never ended, serving videos which
// were never in the playlist.
export function continuationTokenOf(node: any): string | null {
  return (
    node?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ??
    node?.continuationItemRenderer?.button?.buttonRenderer?.command?.continuationCommand?.token ??
    node?.continuationItemViewModel?.continuationCommand?.innertubeCommand?.continuationCommand?.token ??
    null
  )
}

function isContinuationItem(node: any): boolean {
  return !!(node?.continuationItemRenderer || node?.continuationItemViewModel)
}

function extractContinuationToken(data: any): string | null {
    const c = selectedTabContent(data)
    const rich = c?.richGridRenderer?.contents ?? []
    const last = rich[rich.length - 1]
    let token = continuationTokenOf(last)
    if (!token) {
      const sections = c?.sectionListRenderer?.contents ?? []
      for (const sec of sections) {
        const items = sec?.itemSectionRenderer?.contents ?? []
        for (const item of items) {
          const t = continuationTokenOf(item)
          if (t) token = t
        }
        const t = continuationTokenOf(sec)
        if (t) token = t
      }
    }
    if (!token) {
      const playlistItems = c?.playlistVideoListRenderer?.contents ?? []
      const lastPl = playlistItems[playlistItems.length - 1]
      token = continuationTokenOf(lastPl)
    }
    return token
}

function extractSearchContinuationToken(data: any): string | null {
  const sections = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
    ?.sectionListRenderer?.contents ?? []
  for (const sec of sections) {
    const token = continuationTokenOf(sec)
    if (token) return token
  }
  return null
}

function extractContinuationVideos(data: any): { videos: Video[]; token: string | null } {
  const videos: Video[] = []
  const seen = new Set<string>()
  let token: string | null = null
  try {
    const eps = data?.onResponseReceivedEndpoints ?? data?.onResponseReceivedActions
      ?? data?.onResponseReceivedCommands ?? []
    log(`extractContinuationVideos: ${eps.length} endpoints`)
    for (const ep of eps) {
      const appendAction = ep?.appendContinuationItemsAction
      if (appendAction) {
        const items = appendAction?.continuationItems ?? []
        // Reuse the same collector the initial page load uses. The previous loop only
        // understood richItemRenderer -> lockupViewModel, which is the home/channel
        // grid shape; history and subscriptions continue as sectionList/videoRenderer
        // and yielded nothing, silently ending pagination after page one.
        for (const item of items) {
          collectItemVideos(item, videos, seen)
          const next = continuationTokenOf(item)
          if (next) token = next
        }
      }
    }
  } catch (e: any) { log(`extractContinuationVideos ERROR: ${e.message}`) }
  log(`extractContinuationVideos result: ${videos.length} videos, token=${token ? token.slice(0,20)+'...' : 'null'}`)
  return { videos, token }
}

// Only routes listed here have a real feed URL. Anything else must fail loudly - see
// fetchFreshData.
const ROUTE_URLS: Record<string, string> = {
  subscriptions: '/feed/subscriptions',
  history: '/feed/history',
  'watch-later': '/playlist?list=WL',
  liked: '/playlist?list=LL',
}

// This had its own brace-matcher (duplicated again inside fetchFreshData) that tested
// `text[i-1] !== '\\'` for the closing quote - which misreads a literal backslash before
// that quote as an escape, never closes the string, and returns null, silently emptying
// a whole feed. parseJSONBlock tracks escapes properly, and tryFindInText already covers
// strictly more assignment forms than the two spelled out here.
export function parseInitialData(text: string): any | null {
  return tryFindInText(text, 'ytInitialData')
}

async function fetchInitialData(path: string, label = path): Promise<any> {
  const url = location.origin + path + (path.includes('?') ? '&' : '?') + 'df=' + Date.now()
  try {
    const res = await fetch(url, { credentials: 'include', headers: { Accept: 'text/html' } })
    if (!res.ok) { log(`fetchInitialData(${label}): HTTP ${res.status}`); return null }
    return parseInitialData(await res.text())
  } catch (e: any) {
    log(`fetchInitialData(${label}) ERROR: ${e.message}`)
    return null
  }
}

export async function fetchFreshData(route: string): Promise<{ videos: Video[]; token: string | null } | null> {
  // No `|| '/'` fallback. That silently served the *homepage* for any unmapped route,
  // so /playlist?list=LL ("Liked") and /shorts/<id> rendered home-feed videos under a
  // Playlist/blank header - wrong content, presented as if it were right. Returning
  // null lets the caller show an honest empty state instead.
  const path = ROUTE_URLS[route]
  if (!path) { log(`fetchFreshData: no feed URL mapped for route "${route}"`); return null }

  // If we are already on this route's page, its ytInitialData is right there in the
  // document's own inline scripts. Re-fetching the page to parse the same JSON cost
  // 3.3 MB on a real history feed. Home already read locally first via
  // extractPageVideosWithContinuation; the other feeds never did.
  if (location.pathname + location.search === path || location.pathname === path) {
    const local = extractFromScripts('ytInitialData')
    if (local) {
      const videos = extractFromData(local)
      if (videos.length) {
        log(`fetchFreshData(${route}): served from this page's own ytInitialData, no fetch`)
        return { videos, token: extractContinuationToken(local) }
      }
    }
  }

  const d = await fetchInitialData(path, route)
  if (!d) return null
  return { videos: extractFromData(d), token: extractContinuationToken(d) }
}

export async function fetchSearchResults(query: string): Promise<PageResult> {
  log(`=== fetchSearchResults: "${query}" ===`)
  if (!query.trim()) return emptyPageResult()
  const d = await fetchInitialData(`/results?search_query=${encodeURIComponent(query.trim())}`, 'search')
  if (!d) return emptyPageResult()
  const videos = extractFromData(d)
  // extractChannelsFromData used to re-run extractSearchItems (and its full recursive
  // scanChannelRenderers walk) over the same multi-megabyte payload just to pull the
  // channels back out. They are already in `items`.
  const items = extractSearchItems(d)
  const channels = items.flatMap((i) => (i.kind === 'channel' ? [i.channel] : []))
  const token = extractSearchContinuationToken(d)
  log(`fetchSearchResults: ${videos.length} videos, ${channels.length} channels, token=${token ? 'yes' : 'no'}`)
  return { videos, channels, items, continuation: token }
}

export interface ChannelPageResult {
  channel: Channel | null
  videos: Video[]
  continuation: string | null
}

export async function fetchChannelPage(channelId: string): Promise<ChannelPageResult> {
  log(`=== fetchChannelPage: ${channelId} ===`)
  if (!channelId) return { channel: null, videos: [], continuation: null }

  const d = await fetchInitialData(`/channel/${channelId}/videos`, 'channel')
    ?? await callInnerTube('browse', { browseId: channelId })
  if (!d) return { channel: null, videos: [], continuation: null }
  const channel = extractChannelHeader(d)
  log(`browse header keys: ${Object.keys(d?.header ?? {}).join(', ')}`)
  const videos = extractFromData(d)
  const token = extractContinuationToken(d)
  log(`fetchChannelPage: "${channel?.name ?? ''}" ${videos.length} videos, token=${token ? 'yes' : 'no'}`)
  return { channel, videos, continuation: token }
}

// Paginates any browse feed - home, subscriptions, history, watch-later, channel -
// since they all continue through the same `browse` endpoint with a continuation
// token. Named for the channel feed originally, which was the only caller.
export async function fetchBrowseContinuation(token: string): Promise<{ videos: Video[]; token: string | null }> {
  const data = await callInnerTube('browse', { continuation: token })
  if (!data) return { videos: [], token: null }
  return extractContinuationVideos(data)
}

export interface PlaylistItem {
  id: string
  title: string
  videoCount: string
  url: string
}

function playlistFromLockup(lockup: any): PlaylistItem | null {
  if (!lockup?.contentId) return null
  if (!PLAYLIST_LOCKUP.test(lockup.contentType ?? '')) return null
  const lmv = lockup.metadata?.lockupMetadataViewModel
  const title = extractText(lmv?.title?.content)
  if (!title) return null
  const videoCount = findIn(lockup.contentImage, (o) => extractText(o.thumbnailBadgeViewModel)) ?? ''
  return { id: lockup.contentId, title, videoCount, url: lockupUrl(lockup) }
}

function playlistFromGridRenderer(r: any): PlaylistItem | null {
  const id = r?.playlistId
  if (!id) return null
  const title = extractText(r.title)
  if (!title) return null
  const videoCount = extractText(r.videoCountText) || extractText(r.videoCountShortText)
  return { id, title, videoCount, url: `/playlist?list=${id}` }
}

export function extractChannelPlaylists(data: any): PlaylistItem[] {
  const out = new Map<string, PlaylistItem>()
  findIn(selectedTabContent(data), (o) => {
    const p = playlistFromLockup(o.lockupViewModel) ?? playlistFromGridRenderer(o.gridPlaylistRenderer)
    if (p && !out.has(p.id)) out.set(p.id, p)
  })
  return [...out.values()]
}

export async function fetchChannelPlaylists(channelId: string): Promise<PlaylistItem[]> {
  if (!channelId) return []
  const d = await fetchInitialData(`/channel/${channelId}/playlists`, 'channel-playlists')
  return d ? extractChannelPlaylists(d) : []
}

export async function fetchUserPlaylists(): Promise<PlaylistItem[]> {
  const d = await fetchInitialData('/feed/playlists', 'playlists')
  return d ? extractChannelPlaylists(d) : []
}

export interface SavePlaylist {
  id: string
  title: string
  saved: boolean
}

// Matches on shape (a playlistId next to a containsSelectedVideos state) rather than on
// the wrapper key, so the renderer -> viewModel renames YouTube keeps doing don't break it.
function addToOptions(data: any): SavePlaylist[] {
  const out = new Map<string, SavePlaylist>()
  findIn(data, (o) => {
    if (typeof o.playlistId !== 'string' || o.containsSelectedVideos === undefined) return
    const title = extractText(o.title)
    // 'ALL' | 'SOME' | 'NONE' - one video is selected here, so only ALL means saved.
    if (title && !out.has(o.playlistId)) out.set(o.playlistId, { id: o.playlistId, title, saved: o.containsSelectedVideos === 'ALL' })
  })
  return [...out.values()]
}

// Every playlist this video can be saved to - Watch later, Liked-style system lists and
// the user's own - each with whether the video is already in it.
export async function fetchSavePlaylists(videoId: string): Promise<SavePlaylist[]> {
  const data = await callInnerTube('playlist/get_add_to_playlist', {
    videoIds: [videoId],
    excludeWatchLater: false,
  })
  const out = addToOptions(data)
  if (out.length) return out

  log('fetchSavePlaylists: no add-to options in response, falling back to the playlists feed')
  // ponytail: the feed carries no saved-state, so the fallback picker shows every row
  // unchecked. Good enough to still save; drop it if get_add_to_playlist stays stable.
  const feed = await fetchUserPlaylists()
  if (!feed.length) return []
  return [
    { id: 'WL', title: 'Watch later', saved: false },
    ...feed.map((p) => ({ id: p.id, title: p.title, saved: false })),
  ]
}

// Creates the playlist with the video already in it - one call, same as the native
// dialog's "Create" does.
export async function createPlaylistWithVideo(
  title: string,
  videoId: string,
  privacy: 'PRIVATE' | 'UNLISTED' | 'PUBLIC' = 'PRIVATE'
): Promise<SavePlaylist | null> {
  const name = title.trim()
  if (!name) return null
  const data = await callInnerTube('playlist/create', {
    title: name,
    privacyStatus: privacy,
    videoIds: [videoId],
  })
  const id = data?.playlistId
  if (!id) {
    log('createPlaylistWithVideo failed', JSON.stringify(data?.status ?? data ?? null).slice(0, 200))
    return null
  }
  return { id, title: name, saved: true }
}

export async function setVideoInPlaylist(
  playlistId: string,
  videoId: string,
  add: boolean
): Promise<boolean> {
  const action = add
    ? { action: 'ACTION_ADD_VIDEO', addedVideoId: videoId }
    : { action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: videoId }
  const data = await callInnerTube('browse/edit_playlist', { playlistId, actions: [action] })
  if (data?.status !== 'STATUS_SUCCEEDED') {
    log(`setVideoInPlaylist(${playlistId}, ${add ? 'add' : 'remove'}) failed`,
      JSON.stringify(data?.status ?? data ?? null).slice(0, 200))
    return false
  }
  return true
}

export interface PlaylistPageResult {
  title: string
  videos: Video[]
  token: string | null
}

export async function fetchPlaylistPage(playlistId: string): Promise<PlaylistPageResult> {
  if (!playlistId) return { title: '', videos: [], token: null }
  const d = await fetchInitialData(`/playlist?list=${encodeURIComponent(playlistId)}`, 'playlist')
  if (!d) return { title: '', videos: [], token: null }
  const title =
    extractText(d?.header?.playlistHeaderRenderer?.title) || (d?.metadata?.playlistMetadataRenderer?.title ?? '')
  return { title, videos: extractFromData(d), token: extractContinuationToken(d) }
}

// Search pages page through the `search` endpoint, not `browse`, and hand their items
// back under onResponseReceivedCommands. Without this, fetchContinuation ignored its
// token and re-ran fetchSearchResults - i.e. re-fetched page one, whose items all
// deduped away, so scroll-loading marked the feed exhausted after a single wasted fetch.
export async function fetchSearchContinuation(
  token: string
): Promise<{ items: SearchItem[]; token: string | null }> {
  const data = await callInnerTube('search', { continuation: token })
  if (!data) return { items: [], token: null }
  const sink = newSearchItemSink()
  let next: string | null = null
  const commands = data.onResponseReceivedCommands ?? data.onResponseReceivedActions ?? []
  for (const cmd of commands) {
    for (const ci of cmd?.appendContinuationItemsAction?.continuationItems ?? []) {
      for (const item of ci?.itemSectionRenderer?.contents ?? []) collectSearchItem(item, sink)
      next = continuationTokenOf(ci) ?? next
    }
  }
  log(`fetchSearchContinuation: ${sink.items.length} items, token=${next ? 'yes' : 'no'}`)
  return { items: sink.items, token: next }
}

export interface PageResult {
  videos: Video[]
  channels: Channel[]
  items?: SearchItem[]
  continuation: string | null
}

function emptyPageResult(): PageResult {
  return { videos: [], channels: [], continuation: null }
}

export async function extractPageVideosWithContinuation(): Promise<PageResult> {

  const syncData = extractFromScripts('ytInitialData')
  if (syncData) {
    const videos = extractFromData(syncData)
    const token = extractContinuationToken(syncData)
    if (videos.length) return { videos, channels: [], continuation: token }
  }

  const data = await callInnerTube('browse', { browseId: 'FEwhat_to_watch' })
  if (data) {
    const videos = extractFromData(data)
    const token = extractContinuationToken(data)
    if (videos.length) return { videos, channels: [], continuation: token }
  }

  return { videos: [], channels: [], continuation: null }
}

// YouTube serves a 200 for dead videos, playlists and channels and reports the
// failure inside the page payload instead: playabilityStatus for /watch, an ERROR
// alertRenderer for browse pages. Returns YouTube's own reason, or null if fine.
export function extractPageError(): string | null {
  // A genuinely missing playlist/channel is a real HTTP 404 whose body is just an
  // iframe shell - no ytInitialData, so there is no alert to read, and the feed's
  // own fallbacks would happily render the home feed under the wrong heading.
  if (document.title === '404 Not Found' || document.querySelector('iframe[src*="/error?src=404"]')) {
    return 'This page could not be found on YouTube.'
  }
  const ps = location.pathname === '/watch'
    ? extractFromScripts('ytInitialPlayerResponse')?.playabilityStatus
    : null
  if (ps && (ps.status === 'ERROR' || ps.status === 'UNPLAYABLE' || ps.status === 'LOGIN_REQUIRED')) {
    return extractText(ps.reason) || extractText(ps.messages?.[0]) || 'This video is unavailable.'
  }
  const data = extractFromScripts('ytInitialData')
  for (const a of data?.alerts ?? []) {
    const r = a?.alertRenderer ?? a?.alertWithButtonRenderer
    // INFO alerts are ordinary (a real playlist page carries one) - only ERROR counts.
    if (r?.type !== 'ERROR') continue
    const t = extractText(r.text)
    if (t) return t
  }
  // Signed in, a dead playlist comes back as a normal-looking page with neither an
  // alert nor a 404 shell - just an empty contents object. Verified against live
  // YouTube: every working browse page has a renderer under contents, including a
  // search with no results.
  if (data && location.pathname !== '/watch' && !Object.keys(data.contents ?? {}).length) {
    return 'This page could not be found on YouTube.'
  }
  return null
}

export function extractWatchData(): Video {
  const pr = extractFromScripts('ytInitialPlayerResponse')
  if (pr?.videoDetails) {
    const d = pr.videoDetails
    const mf = pr.microformat?.playerMicroformatRenderer
    return {
      id: d.videoId ?? '', title: d.title ?? '', channel: d.author ?? '',
      channelId: d.channelId ?? '', url: `/watch?v=${d.videoId ?? ''}`,
      views: d.viewCount ?? '', published: mf?.publishDate ?? '',
      duration: '', live: d.isLive ?? false, description: d.shortDescription ?? '',
    }
  }
  const titleEl = document.querySelector('h1 yt-formatted-string')
  const channelEl = document.querySelector('ytd-channel-name yt-formatted-string a')
  const viewEl = document.querySelector('ytd-video-view-count-renderer span, span[itemprop="interactionStatistic"] span')
  return {
    id: new URLSearchParams(location.search).get('v') ?? '',
    title: titleEl?.textContent?.trim() ?? '',
    channel: channelEl?.textContent?.trim() ?? '',
    channelId: '', url: location.href,
    views: viewEl?.textContent?.trim() ?? '',
    published: '', duration: '', live: false,
  }
}

export interface CommentItem {
  author: string
  time: string
  text: string
  likesLiked: string
  likesNotliked: string
  commentId: string | null
  stateKey: string | null
  liked: boolean
  likeAction: string | null
  unlikeAction: string | null
  replyParams: string | null
  replyCount: number
  repliesToken: string | null
  signedOut: boolean
  // True only for the optimistic placeholder inserted right after posting: YouTube's
  // create_comment/create_comment_reply response doesn't hand back the new comment's real id
  // or toolbar commands, so this comment has no like/reply capability until a reload replaces
  // it with the real, server-fetched version.
  justPosted: boolean
}

export function localComment(author: string, text: string): CommentItem {
  return {
    author, time: 'now', text, likesLiked: '', likesNotliked: '',
    commentId: null, stateKey: null, liked: false, likeAction: null, unlikeAction: null,
    replyParams: null, replyCount: 0, repliesToken: null, signedOut: false, justPosted: true,
  }
}

// First truthy `pick` over every object in a payload, parents before children. YouTube
// moves renderers between wrappers, so these are looked up by key rather than by path.
function findIn(v: any, pick: (o: any) => any, depth = 0): any {
  if (depth > 25 || typeof v !== 'object' || v === null) return null
  const hit = Array.isArray(v) ? null : pick(v)
  if (hit) return hit
  for (const x of Object.values(v)) {
    const r = findIn(x, pick, depth + 1)
    if (r) return r
  }
  return null
}

function payloadsIn(data: any, payloadKey: string): Map<string, any> {
  const map = new Map<string, any>()
  findIn(data, (o) => { if (o.entityKey && o.payload?.[payloadKey]) map.set(o.entityKey, o.payload[payloadKey]) })
  return map
}

type CommentEntityBase = Pick<CommentItem, 'author' | 'time' | 'text' | 'likesLiked' | 'likesNotliked'>

function parseCommentEntity(p: any): CommentEntityBase | null {
  const text = p?.properties?.content?.content ?? ''
  if (!text) return null
  const likesLiked = p?.toolbar?.likeCountLiked ?? ''
  const likesNotliked = p?.toolbar?.likeCountNotliked ?? ''
  return {
    author: p?.author?.displayName ?? 'Unknown',
    time: p?.properties?.publishedTime ?? '',
    text,
    likesLiked: likesLiked && likesLiked !== '0' ? likesLiked : '',
    likesNotliked: likesNotliked && likesNotliked !== '0' ? likesNotliked : '',
  }
}

// Endpoint-command objects on the engagement toolbar surface entity are shaped
// { innertubeCommand: { clickTrackingParams, commandMetadata, <someEndpoint>: { action, ... } } }.
// The trailing key name varies (performCommentActionEndpoint / createCommentReplyDialogEndpoint / etc.),
// and for perform_comment_action the whole opaque instruction is the `action` string itself
// (confirmed against a real signed-in response — there is no separate `params` field), so we
// search generically rather than assume one field name.
function commandFromSurface(surface: any, name: string): string | null {
  const cmd = surface?.[name]?.innertubeCommand
  if (!cmd || typeof cmd !== 'object') return null

  for (const key of Object.keys(cmd)) {
    if (key === 'commandMetadata' || key === 'clickTrackingParams') continue
    const ep = cmd[key]
    if (ep && typeof ep === 'object') {
      const value = ep.action ?? ep.params ?? ep.createReplyParams ?? ep.createCommentParams
      if (typeof value === 'string' && value) return value
    }
  }

  // The reply command (confirmed live) opens a dialog rather than exposing an endpoint
  // directly: the real createCommentReplyEndpoint.createReplyParams is nested several
  // levels down inside dialog/button renderers (which also embed an unrelated emoji picker
  // full of its own "params" fields), so we search specifically for that unique key name
  // rather than doing a generic deep scan that could pick up the wrong "params" value.
  const replyEndpoint = findIn(cmd, (o) => o.createCommentReplyEndpoint)
  if (typeof replyEndpoint?.createReplyParams === 'string' && replyEndpoint.createReplyParams) {
    return replyEndpoint.createReplyParams
  }

  return null
}

function findRepliesToken(repliesRenderer: any): string | null {
  if (!repliesRenderer) return null
  for (const arr of [repliesRenderer.subThreads, repliesRenderer.contents]) {
    if (!Array.isArray(arr)) continue
    for (const entry of arr) {
      const token = continuationTokenOf(entry)
      if (token) return token
    }
  }
  return null
}

function commentItemFromThread(
  t: any,
  contentEntities: Map<string, any>,
  stateEntities: Map<string, any>,
  surfaceEntities: Map<string, any>
): CommentItem | null {
  const repliesToken = findRepliesToken(t?.replies?.commentRepliesRenderer)

  const legacy = t?.comment?.commentRenderer
  if (legacy) {
    const base = parseCommentRenderer(legacy)
    if (!base) return null
    return {
      ...base,
      commentId: legacy.commentId ?? null,
      stateKey: null,
      liked: false,
      likeAction: null,
      unlikeAction: null,
      replyParams: null,
      replyCount: 0,
      repliesToken,
      signedOut: false,
      justPosted: false,
    }
  }

  let vm = t?.commentViewModel
  while (vm?.commentViewModel && typeof vm.commentViewModel === 'object') vm = vm.commentViewModel
  const key = vm?.commentKey
  const payload = key ? contentEntities.get(key) : null
  const base = payload ? parseCommentEntity(payload) : null
  if (!base) return null

  const commentId = payload?.properties?.commentId ?? vm?.commentId ?? null
  const stateKey = vm?.toolbarStateKey ?? payload?.properties?.toolbarStateKey ?? null
  const state = stateKey ? stateEntities.get(stateKey) : null
  const liked = state?.likeState === 'TOOLBAR_LIKE_STATE_LIKED'

  const surfaceKey = vm?.toolbarSurfaceKey ?? null
  const surface = surfaceKey ? surfaceEntities.get(surfaceKey) : null
  const likeAction = surface ? commandFromSurface(surface, 'likeCommand') : null
  const unlikeAction = surface ? commandFromSurface(surface, 'unlikeCommand') : null
  const replyParams = surface ? commandFromSurface(surface, 'replyCommand') : null
  const signedOut = !!surface?.prepareAccountCommand

  const replyCountRaw = payload?.toolbar?.replyCount ?? ''
  const replyCount = parseInt(String(replyCountRaw).replace(/[^0-9]/g, ''), 10) || 0

  return {
    ...base,
    commentId,
    stateKey,
    liked,
    likeAction,
    unlikeAction,
    replyParams,
    replyCount,
    repliesToken,
    signedOut,
    justPosted: false,
  }
}

function parseCommentRenderer(c: any): CommentEntityBase | null {
  const text = extractText(c?.contentText)
  if (!text) return null
  const likes = c?.voteCount?.simpleText ?? ''
  const likeVal = likes && likes !== '0' ? likes : ''
  return {
    author: c?.authorText?.simpleText ?? 'Unknown',
    time: c?.publishedTimeText?.simpleText ?? '',
    text,
    likesLiked: likeVal,
    likesNotliked: likeVal,
  }
}

export function parseCountText(t: string): string {
  const m = t.match(/([\d.,]+)\s*(ألف|مليون|thousand|million|k|m)?/i)
  if (!m) return ''
  let n = parseFloat(m[1].replace(/,/g, ''))
  if (isNaN(n)) return ''
  const unit = (m[2] || '').toLowerCase()
  if (unit === 'ألف' || unit === 'الف' || unit === 'thousand' || unit === 'k') n *= 1000
  else if (unit === 'مليون' || unit === 'million' || unit === 'm') n *= 1000000
  if (n >= 1000000) return `${(n / 1000000).toFixed(n < 10000000 ? 1 : 0).replace(/\.0$/, '')}M`
  if (n >= 1000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '')}K`
  return String(n)
}

function extractCommentsFromObject(data: any): { count: string; comments: CommentItem[] } {
  const comments: CommentItem[] = []
  const header = findIn(data, (o) => o.commentsHeaderRenderer ?? o.commentsEntryPointHeaderRenderer)
  const count = parseCountText(extractText(header?.commentsCount ?? header?.countText))

  const contentEntities = payloadsIn(data, 'commentEntityPayload')
  const stateEntities = payloadsIn(data, 'engagementToolbarStateEntityPayload')
  const surfaceEntities = payloadsIn(data, 'engagementToolbarSurfaceEntityPayload')
  const add = (t: any) => {
    const item = commentItemFromThread(t, contentEntities, stateEntities, surfaceEntities)
    if (item) comments.push(item)
  }
  findIn(data, (o) => { if (o.commentThreadRenderer) add(o.commentThreadRenderer) })
  if (!comments.length) findIn(data, (o) => { if (o.commentViewModel?.commentKey) add(o) })
  return { count, comments }
}

function findCommentsContinuation(data: any): string | null {
  return findIn(data, (o) => (o.header?.commentsHeaderRenderer || o.commentsHeaderRenderer) && continuationTokenOf(o.contents?.[0]))
}

function findNextCommentsToken(data: any): string | null {
  return findIn(data, ({ continuationItems: items }) => Array.isArray(items)
    && items.some((x) => x.commentThreadRenderer)
    && continuationTokenOf(items.find((x) => x.continuationItemRenderer)))
}

function findCreateCommentParams(data: any): string | null {
  return findIn(data, (o) => typeof o.createCommentParams === 'string' && o.createCommentParams)
}

export interface CommentsPageResult {
  count: string
  comments: CommentItem[]
  token: string | null
  createParams: string | null
  disabled: boolean
}

// "Comments are turned off" and "nobody has commented yet" both arrive as zero comments,
// and we showed "No comments yet" for both. YouTube marks the off case with a
// messageRenderer standing where the threads would be - in the comment-item-section of
// ytInitialData, or as the entire continuation payload from the next API. Matched
// structurally: the message text itself is localized, so reading it would only work in
// English.
function commentsDisabledIn(data: any): boolean {
  return !!findIn(data, (o) => {
    const sec = o.itemSectionRenderer
    if (sec?.sectionIdentifier === 'comment-item-section' && sec.contents?.some((c: any) => c?.messageRenderer)) return true
    const items = (o.reloadContinuationItemsCommand ?? o.appendContinuationItemsAction)?.continuationItems
    return Array.isArray(items) && items.some((i) => i?.messageRenderer) && !items.some((i) => i?.commentThreadRenderer)
  })
}

const NO_COMMENTS: CommentsPageResult = { count: '', comments: [], token: null, createParams: null, disabled: false }

export async function extractCommentsFromPage(): Promise<CommentsPageResult> {
  const page = extractFromScripts('ytInitialData')
  if (commentsDisabledIn(page)) return { ...NO_COMMENTS, disabled: true }
  const token = findCommentsContinuation(page)
  return token ? fetchMoreComments(token) : NO_COMMENTS
}

export async function fetchMoreComments(token: string): Promise<CommentsPageResult> {
  const data = await callInnerTube('next', { continuation: token })
  if (!data) return NO_COMMENTS
  const r = extractCommentsFromObject(data)
  return {
    ...r,
    token: findNextCommentsToken(data),
    createParams: findCreateCommentParams(data),
    disabled: !r.comments.length && !r.count && commentsDisabledIn(data),
  }
}

export async function postCommentAPI(
  commentText: string,
  createParams: string
): Promise<boolean> {
  const data = await callInnerTube('comment/create_comment', {
    commentText,
    createCommentParams: createParams,
  })
  if (!data || data.error) {
    log('postCommentAPI failed', JSON.stringify(data?.error ?? null).slice(0, 200))
    return false
  }
  return true
}

// Replies use a distinct endpoint and field name from top-level comments (confirmed live via
// the reply command's commandMetadata.webCommandMetadata.apiUrl == comment/create_comment_reply,
// paired with createReplyParams rather than createCommentParams).
export async function postCommentReplyAPI(
  commentText: string,
  createReplyParams: string
): Promise<boolean> {
  const data = await callInnerTube('comment/create_comment_reply', {
    commentText,
    createReplyParams,
  })
  if (!data || data.error) {
    log('postCommentReplyAPI failed', JSON.stringify(data?.error ?? null).slice(0, 200))
    return false
  }
  return true
}

export interface CommentActionResult {
  ok: boolean
  liked: boolean | null
}

export async function performCommentAction(
  action: string,
  stateKey?: string | null
): Promise<CommentActionResult> {
  const data = await callInnerTube('comment/perform_comment_action', { actions: [action] })
  if (!data || data.error) {
    log('performCommentAction failed', JSON.stringify(data?.error ?? null).slice(0, 200))
    return { ok: false, liked: null }
  }
  let liked: boolean | null = null
  if (stateKey) {
    const state = payloadsIn(data, 'engagementToolbarStateEntityPayload').get(stateKey)
    if (typeof state?.likeState === 'string') liked = state.likeState === 'TOOLBAR_LIKE_STATE_LIKED'
  }
  return { ok: true, liked }
}

// Handle URLs (/@name, /c/x, /user/x) carry no UC id in the path, but the page they
// serve does - in its own ytInitialData, and in the canonical/og:url meta tag.
export function extractPageChannelId(): string | null {
  const d = extractFromScripts('ytInitialData')
  const fromData = d?.metadata?.channelMetadataRenderer?.externalId
  if (typeof fromData === 'string' && /^UC[\w-]{22}$/.test(fromData)) return fromData
  const href = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href
    ?? document.querySelector<HTMLMetaElement>('meta[property="og:url"]')?.content
    ?? ''
  return href.match(/\/channel\/(UC[\w-]{22})/)?.[1] ?? null
}

// Whether the viewer has liked the current video, read straight from the page payload
// (likeStatusEntity.likeStatus: LIKE | DISLIKE | INDIFFERENT). This is server-rendered
// per-user state, available at load with no render race - unlike the DOM equivalent,
// which has to be scraped out of YouTube's own markup once it appears.
export function extractLikeStatus(): 'LIKE' | 'DISLIKE' | 'INDIFFERENT' | null {
  const data = extractFromScripts('ytInitialData')
  if (!data) return null
  const status = findIn(data, (o) => o.likeStatusEntity)?.likeStatus
  return status === 'LIKE' || status === 'DISLIKE' || status === 'INDIFFERENT' ? status : null
}

// Signed-out check: ytcfg carries LOGGED_IN. Fail open when ytcfg is missing
// (some error pages have none) rather than locking a signed-in user out.
export function isSignedIn(): boolean {
  const cfg = tryFindYTCfg()
  return cfg ? !!cfg.LOGGED_IN : true
}
