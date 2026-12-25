// Form controls for the settings page and the popup, each bound to the settings store:
// it paints itself from the store and writes its changes back through it.
//
// Choices are real radio inputs and checkboxes under the styling, so arrow keys, Tab,
// screen readers and form semantics all work without being rebuilt by hand.

import type { DumbifySettings } from '../core/settings'
import { ACCENTS, ACCENT_THEME, ACCENT_WALLPAPER } from '../core/themes'
import { activeTheme, wallpaperShowing } from '../core/appearance'
import { isHex } from '../core/color'
import type { SettingsStore } from './store'
import { h, setSwitch, switchButton } from './dom'
import { icon, type IconName } from './icons'

type S = DumbifySettings
type Patch = Partial<S>

let uid = 0
const nextId = (prefix: string) => `${prefix}-${++uid}`

export interface Option<T extends string> {
  value: T
  label: string
  icon?: IconName
  hint?: string
}

/** Makes radio inputs that commit what is picked and follow the store. */
export function radios<T extends string>(store: SettingsStore, get: (s: S) => T, set: (v: T) => Patch) {
  const name = nextId('radio')
  const inputs: HTMLInputElement[] = []
  store.subscribe((s) => inputs.forEach((i) => { i.checked = i.value === get(s) }))
  return (value: T, label?: string) => {
    const input = h('input', { type: 'radio', name, value, class: 'sr-only', 'aria-label': label })
    input.checked = value === get(store.value)
    input.addEventListener('change', () => void store.commit(set(value)))
    inputs.push(input)
    return input
  }
}

/** A settings row: what it is on the left, the control on the right. */
export function row(title: string, desc: string, control: HTMLElement | null): HTMLElement {
  return h('div', { class: control ? 'row' : 'row row-stacked' },
    h('div', { class: 'row-text' },
      h('div', { class: 'row-title', text: title }),
      desc ? h('div', { class: 'row-desc', text: desc }) : null,
    ),
    control ? h('div', { class: 'row-control' }, control) : null,
  )
}

/** Hides an element whenever `when` is false. */
export function showWhen(el: HTMLElement, store: SettingsStore, when: (s: S) => boolean): HTMLElement {
  store.subscribe((s) => { el.hidden = !when(s) })
  return el
}

export function segmented<T extends string>(
  store: SettingsStore,
  opts: { label: string; options: Option<T>[]; get: (s: S) => T; set: (v: T) => Patch },
): HTMLElement {
  const radio = radios(store, opts.get, opts.set)
  const group = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': opts.label })
  for (const o of opts.options) {
    const face = h('span', { class: 'seg-face' }, o.icon ? icon(o.icon) : null, o.label ? h('span', { class: 'seg-label', text: o.label }) : null)
    group.appendChild(h('label', { class: 'seg-opt', title: o.hint ?? o.label }, radio(o.value), face))
  }
  return group
}

export function toggle(store: SettingsStore, opts: { label: string; get: (s: S) => boolean; set: (v: boolean) => Patch }): HTMLButtonElement {
  const btn = switchButton(opts.label, false, (on) => void store.commit(opts.set(on)), 'switch')
  store.subscribe((s) => setSwitch(btn, opts.get(s)))
  return btn
}

export function slider(
  store: SettingsStore,
  opts: {
    label: string
    min: number
    max: number
    step: number
    get: (s: S) => number
    set: (v: number) => Patch
    format: (v: number) => string
  },
): HTMLElement {
  const input = h('input', {
    class: 'range', type: 'range', min: String(opts.min), max: String(opts.max), step: String(opts.step),
    'aria-label': opts.label,
  })
  const out = h('output', { class: 'range-value' })
  const paintFill = () => {
    const pct = ((Number(input.value) - opts.min) / (opts.max - opts.min)) * 100
    input.style.setProperty('--fill', `${pct}%`)
  }
  input.addEventListener('input', () => {
    const v = Number(input.value)
    out.textContent = opts.format(v)
    paintFill()
    store.preview(opts.set(v))
  })
  const save = () => void store.commit(opts.set(Number(input.value)))
  input.addEventListener('change', save)
  // A drag that ends where it began fires no change event, but the drag is over.
  input.addEventListener('pointerup', save)
  store.subscribe((s) => {
    const v = opts.get(s)
    input.value = String(v)
    out.textContent = opts.format(v)
    paintFill()
  })
  return h('div', { class: 'range-wrap' }, input, out)
}

/**
 * A hex colour that can also be "follow the theme" (''): a Theme chip, then a swatch
 * that opens the system picker.
 */
export function colorChoice(
  store: SettingsStore,
  opts: { label: string; get: (s: S) => string; set: (v: string) => Patch; fallback: (s: S) => string },
): HTMLElement {
  const themeBtn = h('button', { class: 'chip-btn', type: 'button', text: 'Theme' })
  const picker = h('input', { type: 'color', class: 'color-input', 'aria-label': `${opts.label}: custom colour` })
  const swatch = h('label', { class: 'color-swatch', title: 'Choose a colour' }, picker)
  const hex = h('span', { class: 'color-hex' })
  themeBtn.addEventListener('click', () => void store.commit(opts.set('')))
  picker.addEventListener('input', () => store.preview(opts.set(picker.value)))
  picker.addEventListener('change', () => void store.commit(opts.set(picker.value)))
  store.subscribe((s) => {
    const v = opts.get(s)
    const shown = v || opts.fallback(s)
    picker.value = shown
    swatch.style.setProperty('--swatch', shown)
    hex.textContent = v ? v.toUpperCase() : ''
    themeBtn.setAttribute('aria-pressed', String(!v))
    swatch.classList.toggle('is-custom', !!v)
  })
  return h('div', { class: 'color-choice', role: 'group', 'aria-label': opts.label }, themeBtn, swatch, hex)
}

/** A group of big selectable cards (themes, layouts), as radios underneath. */
export function cardGroup<T extends string>(
  store: SettingsStore,
  opts: {
    label: string
    className: string
    items: { value: T; label: string; sub?: string; art: HTMLElement; title?: string }[]
    get: (s: S) => T
    set: (v: T) => Patch
  },
): HTMLElement {
  const radio = radios(store, opts.get, opts.set)
  const group = h('div', { class: `card-group ${opts.className}`, role: 'radiogroup', 'aria-label': opts.label })
  for (const item of opts.items) {
    group.appendChild(h('label', { class: 'pick-card', title: item.title ?? item.label },
      radio(item.value),
      item.art,
      h('span', { class: 'pick-card-label' },
        h('span', { class: 'pick-card-name', text: item.label }),
        item.sub ? h('span', { class: 'pick-card-sub', text: item.sub }) : null,
        h('span', { class: 'pick-card-check' }, icon('check')),
      ),
    ))
  }
  return group
}

export function checkboxChips(
  store: SettingsStore,
  opts: { label: string; items: { label: string; get: (s: S) => boolean; set: (v: boolean) => Patch }[] },
): HTMLElement {
  const group = h('div', { class: 'check-chips', role: 'group', 'aria-label': opts.label })
  for (const item of opts.items) {
    const input = h('input', { type: 'checkbox', class: 'sr-only' })
    input.addEventListener('change', () => void store.commit(item.set(input.checked)))
    group.appendChild(h('label', { class: 'check-chip' }, input, h('span', { class: 'check-chip-face' }, icon('check'), item.label)))
    store.subscribe((s) => { input.checked = item.get(s) })
  }
  return group
}

/** Accent swatches. `full` adds "from wallpaper" and a custom colour. */
export function accentPicker(store: SettingsStore, full = false): HTMLElement {
  const wrap = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Accent colour' })
  const radio = radios(store, (s) => s.accent, (v) => ({ accent: v }))
  const add = (value: string, label: string, color = '', className = '') => {
    const input = radio(value, label)
    const el = h('label', { class: `swatch ${className}` }, input, h('span', { class: 'swatch-face', title: label }, icon('check')))
    el.style.setProperty('--swatch', color)
    wrap.appendChild(el)
    return { el, input }
  }

  const theme = add(ACCENT_THEME, 'Theme accent', '', 'swatch-theme')
  store.subscribe((s) => {
    const t = activeTheme(s)
    theme.el.style.setProperty('--swatch', t.accent)
    theme.el.style.setProperty('--swatch-2', t.bg)
  })
  const wall = full ? add(ACCENT_WALLPAPER, 'From wallpaper', '', '') : null
  for (const a of ACCENTS) add(a.id, a.name, a.color)
  if (!wall) return wrap

  // Custom: the swatch *is* the system colour picker.
  const picker = h('input', { type: 'color', class: 'color-input', 'aria-label': 'Custom accent colour' })
  const custom = h('label', { class: 'swatch swatch-custom', title: 'Custom colour' }, h('span', { class: 'swatch-face' }, icon('check')), picker)
  picker.addEventListener('input', () => store.preview({ accent: picker.value }))
  picker.addEventListener('change', () => void store.commit({ accent: picker.value }))
  wrap.appendChild(custom)

  store.subscribe((s) => {
    const hasWall = wallpaperShowing(s) && isHex(s.wallpaper.vibrant)
    wall.input.disabled = !hasWall
    wall.el.title = hasWall ? 'From wallpaper' : 'From wallpaper - add a wallpaper first'
    wall.el.style.setProperty('--swatch', hasWall ? s.wallpaper.vibrant : 'transparent')
    const isCustom = isHex(s.accent)
    custom.classList.toggle('is-set', isCustom)
    if (isCustom) {
      custom.style.setProperty('--swatch', s.accent)
      picker.value = s.accent
    }
  })
  return wrap
}
