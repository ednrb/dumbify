import type { Feature, NavigationState, Video, Channel, Route } from '../types'
import { content, renderNotFound, renderNoView, root, sheet, topbar, onAppearance, emptyState, failedState, showToast } from '../core/UIEngine'
import { accountId, extractPageError, extractPageVideosWithContinuation, fetchFreshData, fetchBrowseContinuation, fetchSearchContinuation, fetchSearchResults, fetchChannelPage, fetchChannelPlaylists, fetchUserPlaylists, fetchPlaylistPage, setChannelSubscription } from '../core/DataExtractor'
import type { FeedPage, SearchItem, PlaylistItem } from '../core/DataExtractor'
import { dropPrefetched } from '../core/page-weight'
import { savedList, saveList, type SavedList } from '../core/last-list'
import { navigateTo, linkTo } from '../core/PageManager'
import { wantsNewTab } from '../core/links'
import { h, avatar, enable } from '../ui/dom'
import { UI_LOCALE } from '../ui/routes'
import { icon, svg, type IconName } from '../ui/icons'
import { setCrumbs } from './shell'

const UNITS: Record<string, [Intl.RelativeTimeFormatUnit, number]> = {
  s: ['second', 0], m: ['minute', 0], h: ['hour', 0], d: ['day', 1],
  w: ['week', 7], mo: ['month', 30], y: ['year', 365],
}

function relativeFormats(lang: string): Intl.RelativeTimeFormat[] {
  if (!lang || /^en(-|$)/i.test(lang)) return []
  try {
    if (!Intl.RelativeTimeFormat.supportedLocalesOf(lang).length) return []
    return [new Intl.RelativeTimeFormat(lang), new Intl.RelativeTimeFormat(lang, { style: 'short' })]
  } catch {
    return [] // An invalid page language shouldn't break the feed.
  }
}

// Whole words, so a phrase can be found inside a longer one. Languages differ on spaces around the number.
const words = (text: string) => ` ${text.toLowerCase().replace(/\d+/g, ' $& ').trim().replace(/\s+/g, ' ')} `

// "5 days ago" or "5d ago" as days, or null for a date it can't read. The "ago" matters:
// without it, the "3 S" of "vor 3 Stunden" would pass for seconds.
function daysAgo(text: string, formats: Intl.RelativeTimeFormat[]): number | null {
  const m = text.toLowerCase().match(/(\d+)\s*(mo|[smhdwy])[a-z]*\.?\s+ago\b/)
  if (m) return Number(m[1]) * UNITS[m[2]][1]
  if (/\byesterday\b/i.test(text)) return 1
  const date = text.match(/[a-z]{3,9} \d{1,2}, \d{4}$/i)
  const time = date ? new Date(date[0]).getTime() : NaN
  if (!Number.isNaN(time)) return Math.max(0, Math.round((Date.now() - time) / 86400000))

  // Look for the whole past phrase, including word order and plurals, in YouTube's language.
  // A past stream has a word more: "Emitido hace 3 horas".
  const digits = text.match(/\d+/)
  if (!digits || !formats.length) return null
  const n = Number(digits[0])
  if (!Number.isSafeInteger(n)) return null
  // Accept the Hindi month forms महीना and महीने alongside Intl's माह.
  const phrase = words(text.replace(/महीन[ाे]/, 'माह'))
  for (const format of formats) {
    for (const [unit, days] of Object.values(UNITS)) {
      if (phrase.includes(words(format.format(-n, unit)))) return n * days
    }
  }
  return null
}

function dateBucket(v: Video, days: number | null): string {
  if (v.live) return 'Live now'
  if (v.upcoming) return 'Scheduled'
  if (days === null) return 'Unknown'
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days <= 7) return 'Past week'
  if (days <= 30) return 'Past month'
  return v.published.match(/(\w+)\s+\d{1,2},\s*\d{4}/)?.[1] ?? 'Older'
}

function groupBy(videos: Video[], key: (v: Video) => string): Map<string, Video[]> {
  const groups = new Map<string, Video[]>()
  for (const v of videos) {
    const k = key(v)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k)!.push(v)
  }
  return groups
}

// Named buckets first, then the months newest-first, then what has no usable date.
function dateRank(label: string): number {
  return ({ 'Live now': 0, Scheduled: 1, Today: 2, Yesterday: 3, 'Past week': 4, 'Past month': 5, Older: 7, Unknown: 8 })[label] ?? 6
}

function greeting(now = new Date()): string {
  const hour = now.getHours()
  if (hour >= 5 && hour < 12) return 'Good morning'
  if (hour >= 12 && hour < 18) return 'Good afternoon'
  return 'Good evening'
}

interface PageInfo {
  icon: IconName
  title: string
  sub: string
}

// Worked out per render, not at module load: the home page's date used to be frozen at
// whenever the content script first ran, so a tab left open overnight showed yesterday.
function pageInfo(nav: NavigationState): PageInfo | null {
  switch (nav.route) {
    case 'home':
      return {
        icon: 'home',
        title: greeting(),
        sub: `${new Date().toLocaleDateString(UI_LOCALE, { weekday: 'long', month: 'long', day: 'numeric' })} · Recommended for you`,
      }
    case 'subscriptions':
      return { icon: 'subscriptions', title: 'Subscriptions', sub: 'The latest from channels you follow' }
    case 'history':
      return { icon: 'history', title: 'History', sub: 'Everything you’ve watched, most recent first' }
    case 'watch-later':
      return { icon: 'clock', title: 'Watch later', sub: 'Videos you saved for later' }
    case 'liked':
      return { icon: 'thumb', title: 'Liked videos', sub: 'Everything you’ve given a thumbs up' }
    case 'playlists':
      return { icon: 'playlists', title: 'Playlists', sub: 'Playlists you made or saved' }
    case 'playlist':
      return { icon: 'playlists', title: 'Playlist', sub: '' }
    case 'search':
      return {
        icon: 'search',
        title: nav.searchQuery ? `“${nav.searchQuery}”` : 'Search',
        sub: 'Search results',
      }
    default:
      return null
  }
}

const EMPTY_COPY: Partial<Record<Route, [IconName, string, string]>> = {
  home: ['home', 'No recommendations right now', 'YouTube sends none to a new account, or with watch history off. Try searching instead.'],
  subscriptions: ['subscriptions', 'No new videos', 'Nothing new from the channels you follow.'],
  history: ['history', 'No watch history yet', 'Videos you watch will show up here.'],
  'watch-later': ['clock', 'Nothing saved for later', 'Use Save on any video to add it here.'],
  liked: ['thumb', 'No liked videos', 'Videos you like will show up here.'],
  playlist: ['playlists', 'This playlist is empty', ''],
  search: ['search', 'No results', 'Try different words.'],
  channel: ['film', 'No videos', 'This channel hasn’t posted anything here.'],
}

// Each filter and the oldest it goes, in days.
const DATE_FILTERS: Record<string, number> = { All: Infinity, Today: 0, 'Since yesterday': 1, 'This week': 7, 'This month': 30 }

function renderPageHead(nav: NavigationState) {
  const info = pageInfo(nav)
  if (!info) return
  content.appendChild(h('header', { class: 'df-page-head' },
    h('div', { class: 'df-page-head-body' },
      h('div', { class: 'df-page-icon', 'aria-hidden': 'true' }, icon(info.icon)),
      h('h1', { class: 'df-page-title', text: info.title }),
      info.sub ? h('p', { class: 'df-page-sub', text: info.sub }) : null,
    ),
  ))
}

function renderFilterBar(onFilter: (filter: string) => void, onByCreator: (on: boolean) => void) {
  const chip = (text: string, on = false) => h('button', { type: 'button', class: 'df-chip', text, 'aria-pressed': String(on) })
  const dates = h('div', { class: 'df-toolbar-dates' }, ...Object.keys(DATE_FILTERS).map((o) => chip(o, o === 'All')))
  dates.addEventListener('click', (e) => {
    const picked = (e.target as Element).closest('.df-chip')
    if (!picked) return
    for (const el of dates.children) el.setAttribute('aria-pressed', String(el === picked))
    onFilter(picked.textContent!)
  })
  const byCreator = chip('Group by creator')
  byCreator.addEventListener('click', () => {
    const on = byCreator.getAttribute('aria-pressed') !== 'true'
    byCreator.setAttribute('aria-pressed', String(on))
    onByCreator(on)
  })
  const bar = h('div', { class: 'df-toolbar', role: 'toolbar', 'aria-label': 'Filter' }, dates, byCreator)
  content.appendChild(bar)
  return { bar, dates }
}

// Channel names inside a row are a second link inside the row's own <a>. A plain
// left click goes to the channel; the same gestures that open the row in a new tab open
// the channel in one.
function channelLabel(v: Video): HTMLElement {
  if (!v.channelId) return h('span', { class: 'df-item-channel', text: v.channel })
  const path = `/channel/${v.channelId}`
  const el = h('span', { class: 'df-item-channel df-item-channel-link', role: 'link', tabindex: '0', text: v.channel })
  // Absolute on purpose: a content script's window.open resolves a bare path against
  // the extension's own origin, which opened an error page.
  const openInTab = () => window.open(new URL(path, location.origin).href, '_blank', 'noopener')
  el.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (wantsNewTab(e)) openInTab()
    else navigateTo(path)
  })
  el.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return
    e.preventDefault()
    e.stopPropagation()
    openInTab()
  })
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    e.stopPropagation()
    navigateTo(path)
  })
  return el
}

// A row is a link, and a link can't be a list item too, so each sits in one with no box.
const listItem = (el: HTMLElement) => h('div', { class: 'df-item', role: 'listitem' }, el)

const rowTitle = (text: string) => h('span', { class: 'df-item-title', role: 'heading', 'aria-level': '3', text })

function progressText({ progress, duration }: Video): string {
  if (!progress) return ''
  // The credits are not worth going back for.
  if (progress >= 95) return 'Watched'
  const minutes = duration.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) / 60
  return minutes ? `${Math.ceil(minutes * (1 - progress / 100))} min left` : 'Partly watched'
}

function renderVideo(v: Video): HTMLElement {
  const row = h('a', { class: 'df-item-row' })
  linkTo(row, v.url)

  // Fixed order - channel, views, date, progress - and absent fields simply not rendered, so the
  // separators (drawn in CSS) never leave a gap or a stray dot.
  const meta = h('span', { class: 'df-item-meta' })
  if (v.channel) meta.appendChild(channelLabel(v))
  if (v.views) meta.appendChild(h('span', { class: 'df-item-views', text: v.views }))
  if (v.published) meta.appendChild(h('span', { class: 'df-item-date', text: v.published }))
  const progress = progressText(v)
  if (progress) meta.appendChild(h('span', { class: 'df-item-progress', text: progress }))

  row.append(
    h('span', { class: 'df-item-number', 'aria-hidden': 'true' }),
    h('span', { class: 'df-item-body' }, rowTitle(v.title), meta),
    // Live streams have no length, and a badge inside the title was cut off by the
    // table layout's ellipsis - the length slot carries it instead.
    v.live
      ? h('span', { class: 'df-item-duration df-item-live', text: 'Live' })
      : h('span', { class: 'df-item-duration', text: v.duration }),
  )
  return listItem(row)
}

function renderPlaylistRow(p: PlaylistItem): HTMLElement {
  const row = h('a', { class: 'df-item-row' })
  linkTo(row, p.url)
  const meta = h('span', { class: 'df-item-meta' })
  if (p.videoCount) meta.appendChild(h('span', { class: 'df-item-count', text: p.videoCount }))
  row.append(
    h('span', { class: 'df-item-number', 'aria-hidden': 'true' }),
    h('span', { class: 'df-item-body' }, rowTitle(p.title), meta),
    h('span', { class: 'df-item-duration' }),
  )
  return listItem(row)
}

function skeletonRows(n = 8): DocumentFragment {
  const frag = document.createDocumentFragment()
  for (let i = 0; i < n; i++) {
    frag.appendChild(h('div', { class: 'df-item-row df-skeleton', 'aria-hidden': 'true' },
      h('span', { class: 'df-item-number' }),
      h('span', { class: 'df-item-body' }, h('span', { class: 'df-skel df-skel-title' }), h('span', { class: 'df-skel df-skel-meta' })),
      h('span', { class: 'df-skel df-skel-dur' }),
    ))
  }
  return frag
}

/** Column labels for the table layout; only visible there. */
function tableHead(): HTMLElement {
  return h('div', { class: 'df-table-head', 'aria-hidden': 'true' },
    h('span'), h('span', { text: 'Title' }), h('span', { text: 'Channel' }),
    h('span', { text: 'Views' }), h('span', { text: 'Published' }), h('span', { text: 'Length' }),
  )
}

function dateGroup(label: string) {
  const count = h('span', { class: 'df-group-count' })
  const rows = h('div', { class: 'df-group-rows', role: 'list' })
  const group = h('div', { class: 'df-date-group' },
    label ? h('div', { class: 'df-date-group-header', role: 'heading', 'aria-level': '2' }, h('span', { text: label }), count) : null,
    rows,
  )
  return { group, count, rows }
}

function withVerified<T extends HTMLElement>(el: T, ch: Channel): T {
  if (ch.verified) el.append(icon('verified', 'df-icon df-verified'), h('span', { class: 'df-sr-only', text: 'Verified' }))
  return el
}

function renderChannelCard(ch: Channel, banner = false): HTMLElement {
  const card = h('a', { class: banner ? 'df-channel-card df-channel-banner' : 'df-channel-card' })
  linkTo(card, `/channel/${ch.id}`)
  const body = h('span', { class: 'df-channel-card-body' },
    withVerified(h('span', { class: 'df-channel-card-name', role: 'heading', 'aria-level': '3', text: ch.name }), ch),
    h('span', { class: 'df-channel-card-meta', text: [ch.subscribers, ch.videoCount].filter(Boolean).join(' · ') || 'Channel' }),
  )
  if (ch.description) body.appendChild(h('span', { class: 'df-channel-card-desc', text: ch.description }))
  card.append(avatar(ch.name), body, icon('chevron'))
  return card
}

// YouTube's own subscribe control ignores synthetic clicks (they carry no user
// activation), so subscribing calls the InnerTube endpoint that control calls, with the
// params from the channel page's own data.
function setSubUi(btn: HTMLButtonElement, subscribed: boolean, name: string) {
  btn.classList.toggle('df-on', subscribed)
  btn.classList.toggle('df-btn-primary', !subscribed)
  btn.replaceChildren(subscribed ? icon('check') : icon('plus'), subscribed ? 'Subscribed' : 'Subscribe')
  btn.setAttribute('aria-label', subscribed ? `Unsubscribe from ${name}` : `Subscribe to ${name}`)
  btn.title = subscribed ? 'Click to unsubscribe' : ''
}

// The channel JSON's subscribeState flags are per-variant template defaults, not the live
// state. YouTube's rendered header does show it: a <yt-subscribe-button-view-model> only
// when subscribed, a bare "Subscribe" button when not.
const SUBSCRIBED_HEADER_SELECTOR = [
  'yt-page-header-view-model yt-subscribe-button-view-model',
  'ytd-c4-tabbed-header-renderer yt-subscribe-button-view-model',
  '#channel-header yt-subscribe-button-view-model',
].join(', ')

const UNSUBSCRIBED_HEADER_SELECTOR = [
  'yt-page-header-view-model button[aria-label^="Subscribe" i]',
  'ytd-c4-tabbed-header-renderer button[aria-label^="Subscribe" i]',
  '#channel-header button[aria-label^="Subscribe" i]',
].join(', ')

function detectRealSubscribedState(): boolean | null {
  if (document.querySelector(SUBSCRIBED_HEADER_SELECTOR)) return true
  if (document.querySelector(UNSUBSCRIBED_HEADER_SELECTOR)) return false
  return null
}

let headerPoll = 0

// Waits for YouTube's own header to render, then corrects the initial label from it.
function applyRealSubscribedState(btn: HTMLButtonElement, ch: Channel) {
  let tries = 0
  window.clearInterval(headerPoll)
  headerPoll = window.setInterval(() => {
    const real = detectRealSubscribedState()
    if (real !== null) {
      ch.subscribed = real
      setSubUi(btn, real, ch.name)
    }
    if (real !== null || ++tries >= 15) window.clearInterval(headerPoll)
  }, 200)
}

async function handleSubscribeClick(btn: HTMLButtonElement, ch: Channel) {
  // From here on YouTube's header, which never hears about this change, is out of date.
  window.clearInterval(headerPoll)
  const want = !ch.subscribed
  const params = want ? ch.subParams : ch.unsubParams
  btn.disabled = true
  setSubUi(btn, want, ch.name)
  const ok = !!params && await setChannelSubscription(ch.id, want, params)
  enable(btn)
  if (ok) {
    dropPrefetched()
    ch.subscribed = want
    if (!want && ch.subParams) {
      showToast(`Unsubscribed from ${ch.name}`, () => { if (!ch.subscribed && !btn.disabled) handleSubscribeClick(btn, ch) })
    }
  } else {
    setSubUi(btn, !want, ch.name)
    showToast(`Couldn’t ${want ? 'subscribe to' : 'unsubscribe from'} ${ch.name}`)
  }
}

function renderChannelHead(ch: Channel, videos: Video[], before: HTMLElement) {
  const head = h('header', { class: 'df-channel-head' })
  head.appendChild(avatar(ch.name))

  // handle is a path: "/@Name" for a channel with a handle, "/channel/UC..." without one.
  // Only the handle form is worth showing.
  const handleName = ch.handle.match(/@([^/]+)/)?.[1]
  const count = ch.videoCount || (videos.length ? `${videos.length}+ videos` : '')
  const meta = [handleName ? `@${handleName}` : '', ch.subscribers, count].filter(Boolean).join(' · ')

  const body = h('div', { class: 'df-channel-head-body' }, withVerified(h('h1', { class: 'df-page-title', text: ch.name }), ch))
  if (meta) body.appendChild(h('div', { class: 'df-channel-meta', text: meta }))
  if (ch.description) body.appendChild(h('p', { class: 'df-channel-desc', text: ch.description }))
  head.appendChild(body)

  if (ch.id) {
    const subBtn = h('button', { class: 'df-btn', type: 'button' })
    setSubUi(subBtn, !!ch.subscribed, ch.name)
    subBtn.onclick = () => handleSubscribeClick(subBtn, ch)
    head.appendChild(h('div', { class: 'df-page-aside' }, subBtn))
    applyRealSubscribedState(subBtn, ch)
  }

  before.before(head)
}

function parseViews(v: string): number {
  // "1,234" and "45.248" group thousands; "3,4 Mio." is a decimal.
  const m = v.replace(/[.,](?=\d{3}(?!\d))/g, '').replace(',', '.').match(/([\d.]+)\s*([KMB])?/i)
  if (!m) return 0
  return (parseFloat(m[1]) || 0) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]?.toUpperCase() ?? ''] ?? 1)
}

// Two capsules tilted 30 degrees and overlapping are what make this read as Shorts. The
// arrow is a mask, not an evenodd hole, because a hole cancels out where the two cross.
const SHORTS_CAPSULE =
  'M-3.55 -4.7L3.55 -4.7A4.7 4.7 0 0 1 3.55 4.7L-3.55 4.7A4.7 4.7 0 0 1 -3.55 -4.7Z'

// A page can hold several bundles and every mask needs its own id.
let shortsIconSeq = 0

function shortsIcon(): SVGElement {
  const id = `df-shorts-mask-${++shortsIconSeq}`
  const box = { x: '1.73', y: '0.93', width: '16.55', height: '22.15' }
  return svg('svg', { class: 'df-shorts-icon', viewBox: Object.values(box).join(' '), 'aria-hidden': 'true', focusable: 'false' },
    svg('mask', { id }, svg('rect', { ...box, fill: '#fff' }), svg('path', { d: 'M6.9 7.7L6.9 16.3L13.7 12Z', fill: '#000' })),
    svg('g', { mask: `url(#${id})`, fill: 'currentColor' },
      ...['translate(10.5,7.4) rotate(-30)', 'translate(9.5,16.6) rotate(-30)']
        .map((transform) => svg('path', { transform, d: SHORTS_CAPSULE }))))
}

// History interleaves Shorts with regular videos; each run of them folds into one row.
function shortsBundle(): HTMLElement {
  const summary = h('summary', { class: 'df-item-row df-shorts-summary' },
    h('span', { class: 'df-item-number' }, shortsIcon()),
    h('span', { class: 'df-item-body' },
      h('span', { class: 'df-item-title', text: 'Shorts' }),
      h('span', { class: 'df-item-meta' }, h('span', { class: 'df-item-count df-shorts-count' })),
    ),
    h('span', { class: 'df-shorts-arrow', 'aria-hidden': 'true' }, icon('chevron')),
  )
  return h('details', { class: 'df-shorts-bundle' }, summary, h('div', { class: 'df-shorts-items', role: 'list' }))
}

function updateShortsCount(box: HTMLElement) {
  const n = box.querySelector('.df-shorts-items')!.childElementCount
  box.querySelector('.df-shorts-count')!.textContent = n === 1 ? '1 short' : `${n} shorts`
}

async function fetchPage(nav: NavigationState): Promise<FeedPage | null> {
  switch (nav.route) {
    case 'home': return extractPageVideosWithContinuation()
    case 'search': return fetchSearchResults(nav.searchQuery ?? '')
    case 'channel': return fetchChannelPage(nav.channelId ?? '')
    case 'playlist': return fetchPlaylistPage(nav.playlistId ?? '')
    case 'playlists': {
      const playlists = await fetchUserPlaylists()
      return playlists && { videos: [], token: null, playlists }
    }
    default: return fetchFreshData(nav.route)
  }
}

/** The filters and the channel tab that are on. */
const CHOSEN = '.df-chip[aria-pressed="true"], .df-tab[aria-selected="true"]'

let stopFeed: (() => void) | null = null

const isMinimal = () => root.dataset.level === 'minimal'

export const homeFeedFeature: Feature = {
  mount(nav: NavigationState) {
    content.replaceChildren()

    // A page that genuinely doesn't exist gets the 404. A real YouTube page this
    // extension simply has no view for (a post, a clip, account) says so.
    const pageError = extractPageError()
    if (pageError) {
      renderNotFound(pageError)
      return
    }
    if (nav.route === 'unknown') {
      renderNoView()
      return
    }

    const minimal = isMinimal()
    // The settings can arrive, or change, after the page was drawn.
    const redrawn = () => {
      if (isMinimal() === minimal) return false
      homeFeedFeature.unmount()
      homeFeedFeature.mount(nav)
      return true
    }
    if (minimal && nav.route === 'home') {
      // The box is the top bar's own, which the stylesheet moves to the middle.
      content.append(h('h1', { class: 'df-sr-only', text: 'Search YouTube' }))
      if (document.activeElement === document.body || document.activeElement === sheet) topbar.querySelector('input')!.focus()
      stopFeed = onAppearance(redrawn)
      return
    }
    const noShorts = minimal && ['subscriptions', 'history', 'search'].includes(nav.route)

    renderPageHead(nav)
    const toolbar = nav.route === 'subscriptions' ? renderFilterBar((filter) => {
      if (filter === subscriptionsFilter) return
      subscriptionsFilter = filter
      regroupSubscriptions()
    }, (on) => {
      byCreator = on
      regroupSubscriptions()
    }) : null

    const showsVideos = nav.route !== 'playlists'
    const head = tableHead()
    head.hidden = !showsVideos
    // These two are a list per date group instead.
    const grouped = nav.route === 'subscriptions' || nav.route === 'history'
    const list = h('div', { id: 'df-feed', class: 'df-item-list', role: grouped ? null : 'list', 'aria-busy': 'true' })
    const foot = h('div', { class: 'df-list-foot', role: 'status' })
    content.append(head, list, foot)

    // Everything loaded so far, and the token for what comes next.
    let page: FeedPage | null = null
    // The list on screen: the page itself, or a channel's Popular list, which pages apart.
    let feed: FeedPage | null = null
    let popularLoad: Promise<FeedPage | null> | null = null
    let cancelled = false
    let loadingMore = false
    let moreFailed = false
    const videoIds = new Set<string>()
    const channelIds = new Set<string>()
    let featuredChannelId: string | null = null
    let aboutEl: HTMLElement | null = null
    let tabsEl: HTMLElement | null = null
    let currentTab = 'videos'
    let historyBucket: string | null = null
    let historyRows: HTMLElement | null = null
    let historyCount: HTMLElement | null = null
    let historyGroupSize = 0
    let subscriptionsFilter = 'All'
    let byCreator = false
    const allSubscriptions: Video[] = []
    const subscriptionGroups = new Map<string, ReturnType<typeof dateGroup> & { size: number; age: number }>()
    let lastDays = 0
    // Read each distinct date once, even when the filters regroup the whole feed.
    const formats = toolbar ? relativeFormats(document.documentElement.lang) : []
    const dates = new Map<string, number | null>()
    const daysOld = (v: Video) => v.live || v.upcoming ? 0 : dates.get(v.published) ?? null
    let hasDates = false
    let emptyPages = 0
    const creatorOptions = new Map<string, HTMLOptionElement>()
    let creatorSelect: HTMLSelectElement | null = null

    const sc = sheet
    const nearEnd = () => sc.scrollHeight - sc.scrollTop - sc.clientHeight < 800

    const onScroll = () => {
      if (cancelled || loadingMore || moreFailed || popularLoad || !feed?.token) return
      if (currentTab === 'about' || currentTab === 'playlists' || pastRange()) return
      if (nearEnd()) loadMore()
    }

    // Newest first: once the feed is older than the chosen range, no later page adds to it.
    const pastRange = () => emptyPages >= 2 || lastDays > DATE_FILTERS[subscriptionsFilter]

    // Scrolling is what asks for more, so a first page too short to scroll never asked:
    // on a tall window, or in the card layout, the feed simply stopped. Keep loading
    // until the page is taller than the window or the feed runs out.
    const fillWindow = () => { requestAnimationFrame(onScroll) }

    // A subscription list of any size makes "Group by creator" a wall of headings to scroll
    // through. The picker is the browser's own select - type-ahead and long-list
    // handling for free - and picking a creator goes straight to their channel.
    function updateCreatorSelect(videos: Video[]) {
      if (!byCreator) {
        creatorOptions.clear()
        creatorSelect?.remove()
        creatorSelect = null
        return
      }
      if (!creatorSelect) {
        creatorSelect = h('select', { class: 'df-select', 'aria-label': 'Go to creator' })
        creatorSelect.onchange = () => {
          const id = creatorSelect!.value
          // Leave the picker on its placeholder: navigation is a full page load, and
          // if it never happens a stuck name would claim a filter that isn't applied.
          creatorSelect!.value = ''
          if (id) navigateTo(`/channel/${id}`)
        }
        creatorSelect.appendChild(h('option', { value: '', text: 'Go to creator…' }))
        toolbar?.bar.appendChild(creatorSelect)
      }
      // Only creators we have a channel id for - the rest are nowhere to route to.
      let changed = false
      for (const { channelId, channel } of videos) {
        if (!channelId || !channel) continue
        const previous = creatorOptions.get(channelId)
        if (previous?.text === channel) continue
        previous?.remove()
        creatorOptions.set(channelId, h('option', { value: channelId, text: channel }))
        changed = true
      }
      if (!changed) return
      const sorted = [...creatorOptions.values()].sort((a, b) => a.text.localeCompare(b.text))
      for (const [i, option] of sorted.entries()) {
        // The placeholder occupies the first slot.
        if (!option.parentNode) creatorSelect.insertBefore(option, creatorSelect.options.item(i + 1))
      }
    }

    function regroupSubscriptions() {
      if (!allSubscriptions.length) return
      emptyPages = 0
      subscriptionGroups.clear()
      list.replaceChildren()
      appendSubscriptions(allSubscriptions)
      fillWindow()
    }

    // A continuation can extend several groups. Leave their rows in place so that
    // paging doesn't take focus away from a link. Only a filter change starts over.
    function appendSubscriptions(videos: Video[]) {
      updateCreatorSelect(videos)
      const oldest = hasDates ? DATE_FILTERS[subscriptionsFilter] : Infinity
      const shown = videos.filter((v) => (daysOld(v) ?? Infinity) <= oldest)
      emptyPages = shown.length ? 0 : emptyPages + 1
      const page = groupBy(shown, (v) => byCreator ? v.channel || 'Unknown' : hasDates ? dateBucket(v, daysOld(v)) : '')
      const before = subscriptionGroups.size
      for (const [label, items] of page) {
        let bucket = subscriptionGroups.get(label)
        if (!bucket) {
          const age = byCreator ? 0 : Math.min(...items.map((v) => daysOld(v) ?? 0))
          bucket = { ...dateGroup(label), size: 0, age }
          subscriptionGroups.set(label, bucket)
        }
        bucket.rows.append(...items.map(renderVideo))
        bucket.size += items.length
        bucket.count.textContent = String(bucket.size)
      }
      if (!subscriptionGroups.size) {
        const when = subscriptionsFilter.toLowerCase()
        list.appendChild(emptyState('clock', `Nothing ${when.startsWith('since') ? '' : 'from '}${when}`, 'Try a wider range.'))
      } else if (subscriptionGroups.size !== before) {
        // Creators can arrive out of order, and a page can start a group that belongs above the others.
        const ordered = [...subscriptionGroups].sort(([a, x], [b, y]) =>
          byCreator ? a.localeCompare(b) : dateRank(a) - dateRank(b) || x.age - y.age)
        ordered.forEach(([, { group }], i) => {
          if (!group.parentNode) list.insertBefore(group, list.children.item(i))
        })
      }
    }

    // History arrives already in watched order, grouped by the section label the
    // extractor stamped on ("Today", "Yesterday", "Mar 5, 2026"). Appending keeps that
    // order, so a group only ever ends when the label changes - no regrouping pass, and
    // an expanded Shorts bundle survives the next scroll page.
    function appendHistoryVideo(v: Video) {
      const bucket = v.watchedOn ?? ''
      if (!historyRows || (bucket && bucket !== historyBucket)) {
        historyBucket = bucket
        const made = dateGroup(bucket)
        historyRows = made.rows
        historyCount = made.count
        historyGroupSize = 0
        list.appendChild(made.group)
      }
      historyGroupSize++
      if (historyCount) historyCount.textContent = String(historyGroupSize)
      if (!v.short) { historyRows.appendChild(renderVideo(v)); return }
      // Reuse the trailing bundle so a run split across two scroll pages stays one row.
      const last = historyRows.lastElementChild?.querySelector<HTMLElement>('.df-shorts-bundle')
      const box = last ?? shortsBundle()
      if (!last) historyRows.appendChild(listItem(box))
      box.querySelector('.df-shorts-items')!.appendChild(renderVideo(v))
      updateShortsCount(box)
    }

    function appendVideos(newVids: Video[]) {
      if (list.firstElementChild?.classList.contains('df-empty')) list.replaceChildren()
      if (noShorts) newVids = newVids.filter((v) => !v.short)
      if (!newVids.length) return
      if (nav.route === 'subscriptions') {
        const hadDates = hasDates
        for (const v of newVids) {
          allSubscriptions.push(v)
          if (!dates.has(v.published)) dates.set(v.published, daysAgo(v.published, formats))
          const days = dates.get(v.published) ?? null
          if (days !== null) { lastDays = days; hasDates = true }
        }
        toolbar!.dates.hidden = !hasDates
        if (hasDates !== hadDates) regroupSubscriptions()
        else appendSubscriptions(newVids)
      } else if (nav.route === 'history') {
        newVids.forEach(appendHistoryVideo)
      } else {
        if (currentTab === 'popular' && feed === page) rerenderChannelList()
        else if (currentTab === 'videos' || currentTab === 'popular') {
          // Only the playlist routes have an id here: a video opened from one keeps its place in it.
          list.append(...newVids.map((v) => renderVideo(
            nav.playlistId && !v.url.includes('list=') ? { ...v, url: `${v.url}&list=${nav.playlistId}` } : v)))
        }
      }
    }

    // Returns how many items were actually new, so loadMore can tell real progress
    // from a page that only repeated what we already have.
    function appendSearchItems(items: SearchItem[]): number {
      if (list.querySelector('.df-empty')) list.replaceChildren()
      const channels: Channel[] = []
      const videos: Video[] = []
      for (const item of items) {
        if (item.kind === 'channel') {
          if (item.channel.id === featuredChannelId) continue
          if (channelIds.has(item.channel.id)) continue
          channelIds.add(item.channel.id)
          channels.push(item.channel)
        } else {
          if (videoIds.has(item.video.id)) continue
          videoIds.add(item.video.id)
          videos.push(item.video)
        }
      }
      channels.forEach((c) => list.appendChild(listItem(renderChannelCard(c))))
      for (const v of videos) if (!noShorts || !v.short) list.appendChild(renderVideo(v))
      return channels.length + videos.length
    }

    function rerenderChannelList() {
      const { videos } = feed!
      const shown = currentTab === 'popular' && feed === page
        ? [...videos].sort((a, b) => parseViews(b.views) - parseViews(a.views))
        : videos
      if (shown.length) list.replaceChildren(...shown.map(renderVideo))
      else showEmpty()
    }

    function renderPlaylists(items: PlaylistItem[]) {
      list.replaceChildren(...items.length
        ? items.map(renderPlaylistRow)
        : [emptyState('playlists', 'No playlists to show')])
    }

    async function loadPlaylists() {
      if (page && !page.playlists) {
        list.replaceChildren(skeletonRows(5))
        page.playlists = await fetchChannelPlaylists(nav.channelId ?? '').catch(() => null) ?? undefined
        if (cancelled || currentTab !== 'playlists') return
      }
      if (page?.playlists) renderPlaylists(page.playlists)
      else list.replaceChildren(failedState(loadPlaylists))
    }

    function showFeed(next: FeedPage) {
      if (next === feed) return
      feed = next
      moreFailed = false
      settle()
    }

    async function loadPopular() {
      const main = page!
      if (!main.popular && main.popularToken) {
        list.replaceChildren(skeletonRows())
        popularLoad ??= fetchBrowseContinuation(main.popularToken).catch(() => null)
        const popular = await popularLoad
        popularLoad = null
        if (cancelled) return
        if (popular?.videos.length) main.popular = popular
        fillWindow()
        if (currentTab !== 'popular') return
      }
      // Without YouTube's own ranking, sort what is loaded.
      showFeed(main.popular ?? main)
      rerenderChannelList()
    }

    function setTab(tab: string) {
      if (tab === currentTab) return
      currentTab = tab
      tabsEl?.querySelectorAll<HTMLElement>('.df-tab').forEach((el) => {
        const on = el.dataset.tab === tab
        el.classList.toggle('df-active', on)
        el.setAttribute('aria-selected', String(on))
      })
      if (aboutEl) aboutEl.hidden = tab !== 'about'
      list.hidden = tab === 'about'
      head.hidden = foot.hidden = tab === 'about' || tab === 'playlists'
      if (tab === 'videos') {
        showFeed(page!)
        rerenderChannelList()
      }
      if (tab === 'popular') loadPopular()
      if (tab === 'playlists') loadPlaylists()
    }

    function renderChannelTabs(before: HTMLElement) {
      tabsEl = h('div', { class: 'df-tabs', role: 'tablist', 'aria-label': 'Channel sections' })
      const tabs: [string, string][] = [['videos', 'Videos'], ['popular', 'Popular'], ['playlists', 'Playlists'], ['about', 'About']]
      tabs.forEach(([id, label], i) => {
        const tab = h('button', { type: 'button', role: 'tab', class: i === 0 ? 'df-tab df-active' : 'df-tab', 'data-tab': id, 'aria-selected': String(i === 0), text: label })
        tab.addEventListener('click', () => setTab(id))
        tabsEl!.appendChild(tab)
      })
      before.before(tabsEl)
    }

    function renderChannelAbout(ch: Channel, before: HTMLElement) {
      aboutEl = h('div', { class: 'df-channel-about', hidden: true },
        h('p', { class: 'df-channel-about-desc', text: ch.description || 'No description yet.' }),
      )
      if (ch.handle) {
        const link = h('a', {
          href: `https://www.youtube.com${ch.handle}`, target: '_blank', rel: 'noopener noreferrer',
          text: `youtube.com${ch.handle}`,
        })
        aboutEl.appendChild(h('div', { class: 'df-channel-about-links' }, link))
      }
      before.before(aboutEl)
    }

    function showEmpty() {
      const [iconName, title, detail] = EMPTY_COPY[nav.route] ?? ['film', 'No videos to show', '']
      const text = nav.route === 'search' && nav.searchQuery ? `Nothing matched “${nav.searchQuery}”. Try different words.` : detail
      list.replaceChildren(emptyState(iconName, title, text))
    }

    async function loadMore() {
      const from = feed!
      loadingMore = true
      moreFailed = false
      foot.replaceChildren()
      const loading = [...skeletonRows(2).children]
      list.append(...loading)
      const more = nav.route === 'search' ? fetchSearchContinuation : fetchBrowseContinuation
      const result = await more(from.token!).catch(() => null)
      if (cancelled) return
      loading.forEach((row) => row.remove())
      loadingMore = false
      // The reader may have changed tabs meanwhile, so this can belong to the other list.
      const onScreen = from === feed
      if (!result) {
        if (!onScreen) return fillWindow()
        // Only the button asks again, and not every scroll.
        moreFailed = true
        foot.replaceChildren('Couldn’t load more.', h('button', { class: 'df-btn', type: 'button', onclick: retryMore }, 'Try again'))
        return
      }
      const known = new Set(from.videos.map((v) => v.id))
      const videos = result.videos.filter((v) => !known.has(v.id))
      from.videos.push(...videos)
      from.items?.push(...result.items ?? [])
      const added = result.items ? appendSearchItems(result.items) : videos.length
      if (videos.length && onScreen) appendVideos(videos)
      // A fetch that yields nothing new means we are at the end of what this route
      // can page through. Stop, rather than letting the unchanged page height keep
      // the bottom-of-feed check true and refetch on every further scroll event.
      from.token = added ? result.token : null
      settle()
    }

    function settle() {
      foot.textContent = feed!.token ? '' : 'That’s everything'
      fillWindow()
    }

    function retryMore() {
      // The button is about to go: from the last row, Tab carries on into the new ones.
      [...list.querySelectorAll('a')].at(-1)?.focus({ preventScroll: true })
      void loadMore()
    }

    const showFailed = () => list.replaceChildren(failedState(() => load(null)))

    const load = (saved: SavedList | null) => {
      doLoad(saved).then(() => { if (saved) putBack(saved) }).catch(() => { if (!cancelled) showFailed() })
    }

    function putBack({ view, open, scroll }: SavedList) {
      const chosen = [...content.querySelectorAll<HTMLElement>(CHOSEN)]
      for (const el of content.querySelectorAll<HTMLElement>('.df-chip, .df-tab')) {
        if (view.includes(el.textContent) && !chosen.includes(el)) el.click()
      }
      list.querySelectorAll('details').forEach((box, i) => { box.open = open[i] })
      sc.scrollTop = scroll
    }

    const onLeave = () => {
      if (page) saveList(accountId(), {
        page,
        view: [...content.querySelectorAll(CHOSEN)].map((el) => el.textContent),
        open: [...list.querySelectorAll('details')].map((box) => box.open),
        scroll: sc.scrollTop,
      })
    }

    async function doLoad(saved: SavedList | null) {
      if (!saved) {
        list.setAttribute('aria-busy', 'true')
        list.replaceChildren(skeletonRows())
      }
      page = saved ? saved.page : await fetchPage(nav).catch(() => null)
      if (cancelled) return
      list.removeAttribute('aria-busy')
      list.replaceChildren()
      if (!page) return showFailed()
      feed = page
      if (nav.route === 'playlists') {
        renderPlaylists(page.playlists ?? [])
        return
      }
      if (nav.route === 'channel') {
        const channel = page.channel ?? {
          id: nav.channelId ?? '',
          name: page.videos[0]?.channel || 'Channel',
          handle: '',
          subscribers: '',
          videoCount: '',
          description: '',
          verified: false,
        }
        setCrumbs(channel.name)
        document.title = `${channel.name} · Dumbify`
        renderChannelHead(channel, page.videos, head)
        renderChannelTabs(head)
        renderChannelAbout(channel, head)
      } else if (page.title) {
        content.querySelector('.df-page-title')!.textContent = page.title
        setCrumbs(page.title)
        document.title = `${page.title} · Dumbify`
      }
      const featured = page.items?.find((i) => i.kind === 'channel')?.channel
      if (featured) {
        featuredChannelId = featured.id
        head.before(renderChannelCard(featured, true))
      }

      if (page.items?.length) appendSearchItems(page.items)
      else if (page.videos.length) appendVideos(page.videos)
      else showEmpty()
      settle()

      // Back returns to the tab that was left, whatever the address says.
      const startTab = !saved && nav.route === 'channel' && location.pathname.match(/\/(about|playlists)\/?$/)
      if (startTab) setTab(startTab[1])
    }

    sc.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('pagehide', onLeave)
    // A layout switch (list to cards, say) changes how tall the page is.
    const offAppearance = onAppearance(() => { if (!redrawn()) fillWindow() })
    stopFeed = () => {
      cancelled = true
      sc.removeEventListener('scroll', onScroll)
      window.removeEventListener('pagehide', onLeave)
      offAppearance()
    }

    load(savedList(accountId()))
  },

  unmount() {
    stopFeed?.()
    stopFeed = null
    content.replaceChildren()
  },

  update() {
    location.reload()
  },
}
