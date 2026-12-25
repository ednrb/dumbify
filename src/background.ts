import { completeUploads, getSettings, migrateStorage, onSettingsChange } from './core/storage'
import { analyzeUpload } from './core/analyze'
import { sameInjectedFiles } from './core/registration'

// The reading view is registered at runtime rather than declared in the manifest, so
// that switching Dumbify off injects nothing at all - no stylesheet, no bundle. See the
// deferContentScripts plugin in vite.config.ts for the build side of this.
const SCRIPT_ID = 'dumbify-reading-view'

// `vite dev` keeps the static declaration for HMR. Chrome already injects it there and
// it cannot be unregistered, so leave it alone.
function staticallyDeclared(): boolean {
  return !!chrome.runtime.getManifest().content_scripts?.length
}

// The hashed js/css filenames are only known at build time, so the vite plugin writes
// the manifest entry it removed to this file.
async function wantedScript(): Promise<chrome.scripting.RegisteredContentScript> {
  const res = await fetch(chrome.runtime.getURL('content-scripts.json'))
  const [spec] = (await res.json()) as chrome.scripting.RegisteredContentScript[]
  return { ...spec, id: SCRIPT_ID, persistAcrossSessions: true }
}

// Returns whether the registration actually changed, so callers only disturb open tabs
// when something moved. The live registration is the source of truth rather than a
// remembered flag: the worker is torn down between events and wakes with no memory.
async function syncContentScript(): Promise<boolean> {
  if (staticallyDeclared()) return false

  const { enabled } = await getSettings()
  const [current] = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] })

  if (!enabled) {
    if (!current) return false
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] })
    return true
  }

  // Not just "is anything registered" - a registration left over from the previous
  // version points at filenames this build no longer has. See core/registration.ts.
  const wanted = await wantedScript()
  if (current && sameInjectedFiles(current, wanted)) return false

  // updateContentScripts would be one call, but it fails when nothing is registered yet.
  // Unregistering first covers the fresh install and the stale-after-update case alike.
  if (current) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] })
  await chrome.scripting.registerContentScripts([wanted])
  return true
}

// Nothing is injected while the switch is off, so an already-open tab has no content
// script left to notice the change - the reload has to come from here, both ways.
async function reloadYouTubeTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' })
  await Promise.all(tabs.map((t) => (t.id ? chrome.tabs.reload(t.id) : undefined)))
}

// A registration that throws leaves the extension silently doing nothing at all, which
// is indistinguishable from the switch being off. Say so.
function sync(): Promise<boolean> {
  return syncContentScript().catch((err) => {
    console.error('[Dumbify] could not update the content script registration:', err)
    return false
  })
}

// v1 kept the background image inside the settings object; move it out before anything
// else reads or writes settings. A failure here is survivable - every read path falls
// back to the inline copy - so it is logged rather than allowed to stop the sync.
chrome.runtime.onInstalled.addListener(() => {
  void migrateStorage()
    .catch((err) => console.error('[Dumbify] settings migration failed:', err))
    .finally(() => {
      void sync()
      // A v1 background image arrives in the gallery without a thumbnail or colours -
      // the colours are what "accent from wallpaper" and the first paint use.
      void completeUploads(analyzeUpload).catch((err) => console.error('[Dumbify] wallpaper analysis failed:', err))
    })
})
chrome.runtime.onStartup.addListener(() => { void sync() })

// Every settings write lands here, not just the switch - reload only if the switch was
// the thing that moved, or changing a font would reload every YouTube tab.
onSettingsChange(() => {
  void sync().then((changed) => {
    if (changed) return reloadYouTubeTabs()
  })
})

interface YTCfgMessage {
  type: 'GET_YT_CFG'
}

interface OpenOptionsMessage {
  type: 'OPEN_OPTIONS'
  /** A settings section to scroll to, e.g. "wallpaper". */
  section?: string
}

type BGMessage = YTCfgMessage | OpenOptionsMessage

// Reuses an open settings tab rather than stacking a new one per click, and lands on the
// section asked for.
//
// Found through runtime.getContexts, which lists this extension's own pages with no extra
// permission. tabs.query({ url }) looks like the obvious tool, but without the "tabs"
// permission it silently ignores the url filter and returns every tab - so "the settings
// tab" would have been whatever tab came first, a YouTube tab included, and this would
// have navigated it away.
async function openOptions(section?: string) {
  const page = chrome.runtime.getURL(chrome.runtime.getManifest().options_page ?? 'src/options/index.html')
  const hash = section && /^[a-z-]+$/.test(section) ? `#${section}` : ''
  let tabId: number | undefined
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] })
    tabId = contexts.find((c) => c.documentUrl?.startsWith(page) && c.tabId >= 0)?.tabId
  } catch {
    // Older Chrome: fall through to a new tab.
  }
  if (tabId !== undefined) {
    const tab = await chrome.tabs.update(tabId, { active: true, url: page + hash })
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true })
    return
  }
  await chrome.tabs.create({ url: page + hash })
}

/** A copy of the page's own ytcfg, read in its MAIN world, or null. */
async function readYtCfg(tabId: number): Promise<unknown> {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const cfg = (window as any).ytcfg
      return JSON.parse(JSON.stringify(cfg?.data_ ?? cfg ?? null))
    },
  })
  return res?.result ?? null
}

chrome.runtime.onMessage.addListener((message: BGMessage, sender, sendResponse) => {
  if (message.type === 'OPEN_OPTIONS') {
    void openOptions(message.section)
    return
  }
  const tabId = sender.tab?.id
  if (!tabId) { sendResponse(null); return }
  readYtCfg(tabId).then(sendResponse, () => sendResponse(null))
  return true
})
