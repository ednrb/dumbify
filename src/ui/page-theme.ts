// Dresses an extension page - settings, popup - in the reader's own theme and accent.

import {
  applyAppearance, computeAppearance, systemPrefersDark,
} from '../core/appearance'
import type { DumbifySettings } from '../core/settings'

// Extension pages have their own localStorage, readable synchronously before the async
// settings read returns - which is what stops the popup flashing the default theme open.
const CACHE = 'dumbify:page-appearance'

export function paintFromCache() {
  try {
    const raw = localStorage.getItem(CACHE)
    if (!raw) return
    applyAppearance(document.documentElement, JSON.parse(raw))
  } catch {
    // First run, or storage blocked: the stylesheet's defaults stand.
  }
}

export function themePage(s: DumbifySettings) {
  // The page itself floats over no wallpaper: the theme's own colours, never a panel's.
  const a = computeAppearance(s, systemPrefersDark(), { plain: true })
  applyAppearance(document.documentElement, a)
  try {
    localStorage.setItem(CACHE, JSON.stringify({ vars: a.vars, attrs: a.attrs }))
  } catch { /* ignore */ }
}
