import { mountUI, unmountUI, renderSignedOut, paintEarly } from './core/UIEngine'
import { onNavigate, getNavigationState } from './core/PageManager'
import type { Feature, NavigationState } from './types'
import { isSignedIn } from './core/DataExtractor'
import { shellFeature } from './features/shell'
import { homeFeedFeature } from './features/home-feed'
import { watchPageFeature } from './features/watch-page'

let page: Feature | null = null

// Shorts have no dedicated view: a single short plays through the normal watch
// page, and the shorts feed itself has no equivalent here, so it falls back home.
function redirectShorts(): boolean {
  if (!/^\/shorts(\/|$)/.test(location.pathname)) return false
  const id = location.pathname.match(/^\/shorts\/([\w-]{11})/)?.[1]
  location.replace(id ? `https://www.youtube.com/watch?v=${id}` : 'https://www.youtube.com/')
  return true
}

function sync(nav: NavigationState) {
  if (redirectShorts()) return
  // Every route but /watch - 'unknown' too, which it turns into a 404 or a redirect - is the feed.
  const next = nav.route === 'watch' ? watchPageFeature : homeFeedFeature
  if (page) shellFeature.update(nav)
  else shellFeature.mount(nav)
  if (page === next) return page.update(nav)
  page?.unmount()
  page = next
  page.mount(nav)
}

// main.css hides <body> so the real page never flashes, which means any throw that gets
// past us leaves a permanently blank youtube.com. This is the way back.
function bailToYouTube(err: unknown) {
  console.error('[Dumbify] failed, falling back to YouTube:', err)
  document.documentElement.classList.add('df-failed')
  // The player lives inside our page by now: hand it back before the page goes.
  try { page?.unmount(); shellFeature.unmount() } catch { /* plain YouTube is still better than nothing */ }
  unmountUI()
}

function safeSync(nav: NavigationState) {
  if (document.documentElement.classList.contains('df-failed')) return
  try {
    sync(nav)
  } catch (err) {
    bailToYouTube(err)
  }
}

// chrome.runtime.id disappears when the extension reloads or updates while this tab stays
// open. Nothing works after that, so plain YouTube is better. Any other rejection is a
// failed fetch, which is not worth tearing the page down for.
function watchForLostContext() {
  window.addEventListener('unhandledrejection', (e) => {
    let alive = true
    try {
      alive = !!chrome.runtime?.id
    } catch {
      alive = false
    }
    if (alive) return
    bailToYouTube(e.reason)
  })
}

function init() {
  try {
    watchForLostContext()
    mountUI()
    if (!isSignedIn()) { renderSignedOut(); return }
    onNavigate(safeSync)
  } catch (err) {
    bailToYouTube(err)
    return
  }
  safeSync(getNavigationState())
}

if (!redirectShorts()) {
  // Before YouTube paints anything: the page colour of the reader's own theme, so a
  // dark theme's first frame is dark.
  paintEarly()
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
}
