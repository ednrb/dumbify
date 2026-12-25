import type { Route, NavigationState } from '../types'
import { extractPageChannelId } from './DataExtractor'
import { wantsNewTab } from './links'

function getRoute(pathname: string, list: string | null): Route {
  if (pathname === '/watch') return 'watch'
  if (pathname === '/results') return 'search'
  if (pathname === '/feed/subscriptions') return 'subscriptions'
  if (pathname === '/feed/history') return 'history'
  if (pathname === '/playlist' && list === 'WL') return 'watch-later'
  if (pathname === '/playlist' && list === 'LL') return 'liked'
  if (pathname === '/feed/playlists') return 'playlists'
  if (pathname === '/playlist') return 'playlist'
  if (pathname.startsWith('/channel/') || pathname.startsWith('/@') ||
      pathname.startsWith('/c/') || pathname.startsWith('/user/')) return 'channel'
  if (pathname === '/') return 'home'
  // Legacy vanity URLs (/Couriway) look like nothing in particular from the path
  // alone. The loaded page is what says whether it is a channel.
  if (channelIdFor(pathname)) return 'channel'
  return 'unknown'
}

// Only /channel/<id> spells the channel id out. For handle URLs (/@name, /c/x,
// /user/x) it lives in the page itself.
function channelIdFor(pathname: string): string | null {
  return pathname.match(/\/channel\/(UC[\w-]{22})/)?.[1] ?? extractPageChannelId()
}

export function getNavigationState(): NavigationState {
  const s = new URLSearchParams(location.search)
  const playlistId = s.get('list')
  return {
    route: getRoute(location.pathname, playlistId),
    searchQuery: s.get('search_query'),
    channelId: channelIdFor(location.pathname),
    videoId: s.get('v'),
    playlistId,
  }
}

export function onNavigate(cb: (state: NavigationState) => void) {
  let lastHref = location.href
  const fire = () => {
    if (location.href === lastHref) return
    lastHref = location.href
    cb(getNavigationState())
  }
  window.addEventListener('popstate', fire)
  window.addEventListener('yt-navigate-finish', fire)
}

export function navigateTo(path: string) {
  // Same-origin paths only. new URL() ignores the base for anything that is already
  // absolute, so without this guard a caller passing data through from the page would
  // turn this into an open-redirect sink.
  if (!path.startsWith('/')) return
  const href = new URL(path, 'https://www.youtube.com').href
  if (href === location.href) return
  window.location.href = href
}

// The router keeps the plain left click; Cmd-, middle- and Shift-click stay the browser's.
export function linkTo(el: HTMLAnchorElement, path: string) {
  el.href = path
  el.onclick = (e) => {
    if (wantsNewTab(e)) return
    e.preventDefault()
    e.stopPropagation()
    navigateTo(path)
  }
}
