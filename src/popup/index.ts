import '../ui/controls.css'
import './popup.css'
import '../styles/fonts.css'
import { getPreset, themesFor } from '../core/themes'
import { activeTheme, resolveScheme, systemPrefersDark, wallpaperShowing } from '../core/appearance'
import { FONT_SIZE_MAX, FONT_SIZE_MIN } from '../core/settings'
import { getUploads } from '../core/storage'
import { SettingsStore } from '../ui/store'
import { paintFromCache, themePage } from '../ui/page-theme'
import { h } from '../ui/dom'
import { brandMark, icon } from '../ui/icons'
import { accentPicker, radios, segmented, showWhen, toggle } from '../ui/controls'
import { RATE_URL } from '../ui/rate'

paintFromCache()

function openSettings(section?: string) {
  chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS', section })
  window.close()
}

function label(iconName: Parameters<typeof icon>[0], text: string, extra?: HTMLElement): HTMLElement {
  return h('span', { class: 'pop-label' }, icon(iconName), text, extra ?? null)
}

/** The theme row: a dot per theme for one mode, shown while that mode is in use. */
function themeDots(store: SettingsStore, scheme: 'light' | 'dark'): HTMLElement {
  const key = scheme === 'dark' ? 'darkTheme' : 'lightTheme'
  const wrap = h('div', { class: 'theme-dots', role: 'radiogroup', 'aria-label': 'Theme' })
  const radio = radios(store, (s) => s[key], (v) => ({ [key]: v }))
  for (const t of themesFor(scheme)) {
    const el = h('label', { class: 'theme-dot' }, radio(t.id, t.name), h('span', { class: 'theme-dot-face', title: t.name }))
    el.style.setProperty('--t-bg', t.bg)
    el.style.setProperty('--t-text', t.text)
    el.style.setProperty('--t-accent', t.accent)
    wrap.appendChild(el)
  }
  showWhen(wrap, store, (s) => resolveScheme(s, systemPrefersDark()) === scheme)
  return wrap
}

function sizeStepper(store: SettingsStore): HTMLElement {
  const out = h('output')
  const down = h('button', { type: 'button', 'aria-label': 'Smaller text' }, icon('minus'))
  const up = h('button', { type: 'button', 'aria-label': 'Larger text' }, icon('plus'))
  down.addEventListener('click', () => void store.commit({ fontSize: store.value.fontSize - 1 }))
  up.addEventListener('click', () => void store.commit({ fontSize: store.value.fontSize + 1 }))
  store.subscribe((s) => {
    out.textContent = `${s.fontSize}px`
    down.disabled = s.fontSize <= FONT_SIZE_MIN
    up.disabled = s.fontSize >= FONT_SIZE_MAX
  })
  return h('div', { class: 'stepper', role: 'group', 'aria-label': 'Text size' }, down, out, up)
}

function wallpaperRow(store: SettingsStore): HTMLElement {
  const thumb = h('span', { class: 'wall-thumb', 'aria-hidden': 'true' })
  const name = h('span', { class: 'wall-name' })
  const choose = h('button', { class: 'link-btn', type: 'button', text: 'Choose…', onclick: () => openSettings('wallpaper') })
  const sw = toggle(store, { label: 'Show wallpaper', get: (s) => wallpaperShowing(s), set: (v) => ({ wallpaperEnabled: v }) })
  let shownKey = ''
  store.subscribe(async (s) => {
    const w = s.wallpaper
    const none = w.source === 'none'
    sw.hidden = none
    choose.hidden = !none
    name.textContent = none ? 'None' : w.name || 'Wallpaper'
    const key = `${w.source}:${w.presetId}:${w.uploadId}`
    if (key === shownKey) return
    shownKey = key
    thumb.style.background = ''
    if (w.source === 'preset') {
      const p = getPreset(w.presetId)
      if (p) thumb.style.background = p.css
    } else if (w.source === 'upload') {
      if (w.average) thumb.style.background = w.average
      // The gallery's thumbnail - a few KB - never the file: a 14 MB video read into a
      // popup just to draw 28 pixels cost it tens of megabytes of memory.
      const upload = (await getUploads()).find((u) => u.id === w.uploadId)
      if (upload?.thumbUrl && shownKey === key) thumb.style.backgroundImage = `url("${upload.thumbUrl}")`
    }
  })
  return h('div', { class: 'pop-row' }, label('image', 'Wallpaper'),
    h('span', { class: 'wall-mini' }, thumb, name, choose, sw))
}

async function main() {
  const app = document.getElementById('app')!
  const status = h('div', { class: 'pop-status', role: 'alert' })
  const store = new SettingsStore({
    saved: () => { status.textContent = '' },
    failed: (msg) => { status.textContent = msg },
  })
  await store.load()
  store.subscribe((s) => themePage(s))

  const stateText = h('span', { class: 'pop-state' })
  const header = h('header', { class: 'pop-header' },
    h('span', { class: 'pop-brand' }, brandMark(), 'Dumbify'),
    stateText,
    toggle(store, { label: 'Dumbify on YouTube', get: (s) => s.enabled, set: (v) => ({ enabled: v }) }),
  )

  const themeName = h('span', { class: 'pop-label-value' })
  store.subscribe((s) => { themeName.textContent = activeTheme(s).name })
  const body = h('div', { class: 'pop-body' },
    h('div', { class: 'pop-row' }, label('palette', 'Appearance'), segmented(store, {
      label: 'Appearance',
      options: [
        { value: 'light', label: '', icon: 'sun', hint: 'Light' },
        { value: 'dark', label: '', icon: 'moon', hint: 'Dark' },
        { value: 'auto', label: '', icon: 'monitor', hint: 'Match system' },
      ],
      get: (s) => s.mode,
      set: (v) => ({ mode: v }),
    })),
    h('div', { class: 'pop-row stacked' }, label('sparkles', 'Theme', themeName), themeDots(store, 'light'), themeDots(store, 'dark')),
    h('div', { class: 'pop-row stacked' }, label('drop', 'Accent'), accentPicker(store)),
    h('div', { class: 'pop-row' }, label('textSize', 'Text size'), sizeStepper(store)),
    h('div', { class: 'pop-row' }, label('type', 'Font'), segmented(store, {
      label: 'Font',
      options: [
        { value: 'sans', label: 'Sans' },
        { value: 'serif', label: 'Serif' },
        { value: 'mono', label: 'Mono' },
      ],
      get: (s) => s.font,
      set: (v) => ({ font: v }),
    })),
    h('div', { class: 'pop-row' }, label('layout', 'Layout'), segmented(store, {
      label: 'Layout',
      options: [
        { value: 'list', label: '', icon: 'list', hint: 'List' },
        { value: 'cards', label: '', icon: 'cards', hint: 'Cards' },
        { value: 'table', label: '', icon: 'table', hint: 'Table' },
      ],
      get: (s) => s.layout,
      set: (v) => ({ layout: v }),
    })),
    wallpaperRow(store),
  )

  const off = h('div', { class: 'pop-off' }, icon('power'),
    h('strong', { text: 'Dumbify is off' }),
    h('span', { text: 'YouTube looks like normal YouTube. Switch it on to get the calm, text-first view back.' }))

  store.subscribe((s) => {
    body.hidden = !s.enabled
    off.hidden = s.enabled
    stateText.textContent = s.enabled ? 'On' : 'Off'
  })

  const footer = h('footer', { class: 'pop-footer' },
    h('button', { class: 'btn', type: 'button', onclick: () => openSettings() }, icon('sliders'), 'All settings'),
    h('button', {
      class: 'btn btn-quiet', type: 'button', title: 'Rate Dumbify',
      onclick: () => { chrome.tabs.create({ url: RATE_URL }); window.close() },
    }, icon('star'), 'Rate'),
  )

  app.replaceChildren(h('div', { class: 'pop' }, header, status, body, off, footer))
}

main().catch((err) => {
  console.error('[Dumbify] popup failed:', err)
  document.getElementById('app')!.textContent = 'Couldn’t load settings.'
})
