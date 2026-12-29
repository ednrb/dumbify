// The reading view on (fixture) youtube.com, driven through the real built extension.
import { describe, test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { built, launch, uploadKey } from './harness.mjs'
import { channelPage, commentsPage, feedContinuation, fixtureFor, homePage, playlistPage, playlistPanel, reloadedFeed, sampleVideos, searchContinuation, searchPage, subscriptionsPage, watchPage } from './fixtures.mjs'

const skip = !built() && 'run `npm run build` first'
const V2 = { version: 2 }

// A one-pixel-per-frame record is enough to drive the reading view's wallpaper layer.
const GIF_RECORD = {
  id: 'up-e2e-gif',
  name: 'loop.gif',
  mime: 'image/gif',
  kind: 'animated',
  // 1x1 GIFs, different colours - the layer only needs something decodable.
  dataUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==',
  posterUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAA/wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==',
  width: 1280,
  height: 720,
  bytes: 43,
  addedAt: 1,
}
const GIF_REF = { source: 'upload', uploadId: 'up-e2e-gif', kind: 'animated', name: 'loop.gif', width: 1280, height: 720, average: '#ff0000', vibrant: '#ee2222' }

describe('reading view', { skip }, () => {
  let h
  before(async () => { h = await launch() })
  after(async () => { await h?.close() })
  beforeEach(async () => {
    for (const p of h.context.pages()) await p.close()
    await h.sw.evaluate(() => chrome.storage.local.clear())
    await h.setSettings(V2)
  })

  const rootAttr = (p, name) => p.evaluate((n) => document.getElementById('dumbify-root').getAttribute(`data-${n}`), name)
  const rootVar = (p, name) => p.evaluate((n) => getComputedStyle(document.getElementById('dumbify-root')).getPropertyValue(n).trim(), name)

  test('Minimal: Home is a search box, the sidebar is short, and Calm brings it all back', async () => {
    await h.setSettings({ ...V2, level: 'minimal' })
    const p = await h.youtube('/', { waitFor: '#dumbify-root[data-level="minimal"]' })
    const rows = p.locator('.df-item-row')
    await h.until(async () => (await rows.count()) === 0, { what: 'no feed' })
    const box = await p.locator('.df-search-input').boundingBox()
    assert.ok(box.y > 200 && box.width > 400, JSON.stringify(box))
    await h.until(() => p.evaluate(() => document.activeElement.matches('.df-search-input')), { what: 'focus in the box' })
    assert.deepEqual(await p.locator('.df-sidebar a.df-nav-link').filter({ visible: true }).allInnerTexts(), ['Home', 'Subscriptions', 'Watch later'])
    await h.setSettings({ ...V2, level: 'calm' })
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
    assert.equal(await rows.count(), 18)
    await h.setSettings({ ...V2, level: 'minimal' })
    await h.until(async () => (await rows.count()) === 0, { what: 'the feed gone again' })
    await p.fill('.df-search-input', 'joinery')
    await p.keyboard.press('Enter')
    await p.waitForURL('**/results?search_query=joinery')
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
  })

  test('Minimal leaves Shorts out of lists', async () => {
    await h.setSettings({ ...V2, level: 'minimal' })
    const p = await h.youtube('/feed/history')
    await h.until(async () => (await p.locator('.df-date-group').count()) === 3 && !(await p.locator('.df-shorts-bundle').count()), { what: 'history without Shorts' })
    assert.equal(await p.locator('.df-group-count').first().textContent(), '3')
  })

  test('the home feed renders as a numbered list by default', async () => {
    const p = await h.youtube('/')
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
    assert.equal(await p.locator('#df-feed > .df-item > .df-item-row').count(), 18)
    assert.equal(await rootAttr(p, 'layout'), 'list')
    // Numbers are a CSS counter: every row counts, and each one shows the counter.
    assert.equal(await p.locator('#df-feed > .df-item > .df-item-row').first().evaluate((el) => getComputedStyle(el).counterIncrement), 'df-item 1')
    assert.match(await p.locator('.df-item-number').first().evaluate((el) => getComputedStyle(el, '::before').content), /counter\(df-item/)
    assert.match(await p.locator('.df-page-title').textContent(), /^Good (morning|afternoon|evening)$/)
    assert.deepEqual(h.errors, [])
  })

  test('the font family setting reaches titles, not just body text', async () => {
    // v1 hard-wired every title to Newsreader, so the Font setting barely showed.
    await h.setSettings({ ...V2, font: 'mono' })
    const p = await h.youtube('/')
    await p.waitForSelector('.df-item-title')
    const family = await p.locator('.df-item-title').first().evaluate((el) => getComputedStyle(el).fontFamily)
    assert.match(family, /IBM Plex Mono/)
  })

  test('switching layout re-flows the page live, with no reload', async () => {
    const p = await h.youtube('/')
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
    await p.evaluate(() => { window.__sameDocument = true })
    await h.patchSettings({ layout: 'cards' })
    await h.until(async () => (await rootAttr(p, 'layout')) === 'cards', { what: 'cards layout' })
    assert.equal(await p.locator('#df-feed').evaluate((el) => getComputedStyle(el).display), 'grid')
    assert.equal(await p.locator('#df-feed .df-item-row').first().evaluate((el) => getComputedStyle(el).display), 'flex')

    await h.patchSettings({ layout: 'table' })
    await h.until(async () => (await rootAttr(p, 'layout')) === 'table', { what: 'table layout' })
    assert.equal(await p.locator('.df-table-head').evaluate((el) => getComputedStyle(el).display), 'grid')
    assert.equal(await p.evaluate(() => window.__sameDocument), true)
  })

  test('a theme colours the whole page, and dark readers never get a light first frame', async () => {
    await h.setSettings({ ...V2, mode: 'dark', darkTheme: 'mocha' })
    let p = await h.youtube('/')
    await h.until(async () => (await p.evaluate(() => getComputedStyle(document.getElementById('dumbify-root')).backgroundColor)) === 'rgb(30, 30, 46)', { what: 'mocha background' })
    await p.close()
    // Second load: the reading view is dark from the moment it exists - before the
    // (async) settings read has answered - because the last appearance is cached.
    p = await h.context.newPage()
    await p.addInitScript(() => {
      new MutationObserver((_, obs) => {
        const root = document.getElementById('dumbify-root')
        if (!root) return
        obs.disconnect()
        window.__firstFrame = { scheme: root.getAttribute('data-scheme'), bg: root.style.getPropertyValue('--df-bg') }
      }).observe(document, { childList: true, subtree: true })
    })
    await p.goto('https://www.youtube.com/')
    await p.waitForSelector('#dumbify-root')
    assert.deepEqual(await p.evaluate(() => window.__firstFrame), { scheme: 'dark', bg: '#1e1e2e' })
  })

  test('hidden properties disappear and the separators stay correct', async () => {
    await h.setSettings({ ...V2, showViews: false, showNumbers: false })
    const p = await h.youtube('/')
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
    const row = p.locator('#df-feed > .df-item > .df-item-row').first()
    assert.equal(await row.locator('.df-item-views').evaluate((el) => getComputedStyle(el).display), 'none')
    assert.equal(await row.locator('.df-item-number').evaluate((el) => getComputedStyle(el).display), 'none')
    // Views gone, so the date's separator now follows the channel directly.
    assert.equal(await row.locator('.df-item-date').evaluate((el) => getComputedStyle(el, '::before').content), '"·"')
    await h.patchSettings({ showChannel: false })
    await h.until(async () => (await rootAttr(p, 'hide')) === 'channel views')
    // Channel and views both hidden: the date is first and takes no separator.
    assert.equal(await row.locator('.df-item-date').evaluate((el) => getComputedStyle(el, '::before').content), 'none')
  })

  test('live streams say so in the length slot', async () => {
    const p = await h.youtube('/')
    await p.waitForSelector('.df-item-live')
    assert.equal((await p.locator('.df-item-live').first().textContent()).trim(), 'Live')
  })

  test('sidebar: icons-only rail, and hidden becomes a drawer', async () => {
    await h.setSettings({ ...V2, sidebar: 'rail' })
    const p = await h.youtube('/')
    await h.until(async () => (await p.locator('.df-sidebar').evaluate((el) => el.getBoundingClientRect().width)) < 80, { what: 'rail width' })
    assert.equal(await p.locator('.df-nav-link .df-nav-label').first().evaluate((el) => getComputedStyle(el).display), 'none')

    await h.patchSettings({ sidebar: 'hidden' })
    await h.until(async () => (await p.locator('.df-sidebar').evaluate((el) => el.getBoundingClientRect().right)) <= 0, { what: 'sidebar off screen' })
    await p.click('.df-drawer-btn')
    await h.until(async () => (await p.locator('.df-sidebar').evaluate((el) => el.getBoundingClientRect().left)) >= 0, { what: 'drawer open' })
    await p.keyboard.press('Escape')
    await h.until(async () => !(await p.evaluate(() => document.getElementById('dumbify-root').classList.contains('df-drawer-open'))), { what: 'drawer closed' })
  })

  test('keyboard: Space and Page Down scroll a fresh page, with no click first', async () => {
    const p = await h.youtube('/')
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
    const top = () => p.locator('.df-sheet').evaluate((el) => el.scrollTop)
    await p.keyboard.press('Space')
    await h.until(async () => (await top()) > 100, { what: 'Space to scroll' })
    await p.keyboard.press('Home')
    await h.until(async () => (await top()) === 0, { what: 'Home to scroll back' })
    // Pressed again if need be: one sent while Home is still settling is dropped.
    await h.until(async () => { await p.keyboard.press('PageDown'); return (await top()) > 100 }, { what: 'Page Down to scroll' })
    assert.equal(await p.locator('.df-sheet').evaluate((el) => getComputedStyle(el).outlineStyle), 'none')
  })

  test('keyboard: the first Tab skips to the first video', async () => {
    const p = await h.youtube('/')
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
    await p.keyboard.press('Tab')
    assert.equal(await p.evaluate(() => document.activeElement.textContent), 'Skip to content')
    await p.keyboard.press('Enter')
    assert.ok(await p.locator('.df-item-row').first().evaluate((el) => el === document.activeElement))
  })

  test('keyboard: Space still belongs to the player, and to a comment being typed', async () => {
    const p = await h.youtube('/watch?v=vid00000000', { waitFor: '.df-native-player' })
    await p.evaluate(() => {
      document.getElementById('movie_player').addEventListener('keydown', (e) => {
        if (e.key === ' ') { window.playerSpace = true; e.preventDefault() }
      })
    })
    await p.keyboard.press('Space')
    assert.equal(await p.evaluate(() => window.playerSpace), true)
    assert.equal(await p.locator('.df-sheet').evaluate((el) => el.scrollTop), 0)
    await p.click('.df-comments-btn')
    await p.locator('.df-comment-input').click()
    await p.keyboard.type('two words')
    assert.equal(await p.locator('.df-comment-input').inputValue(), 'two words')
  })

  test('keyboard: search, sidebar and dark mode shortcuts', async () => {
    const p = await h.youtube('/')
    await p.waitForSelector('.df-search-input')
    await p.keyboard.press('ControlOrMeta+k')
    assert.equal(await p.evaluate(() => document.activeElement?.className), 'df-search-input')
    await p.locator('.df-search-input').blur()

    await p.keyboard.press('ControlOrMeta+Shift+L')
    await h.until(async () => (await h.getSettings())?.mode === 'dark', { what: 'dark mode' })
    await h.until(async () => (await rootAttr(p, 'scheme')) === 'dark')

    await p.keyboard.press('ControlOrMeta+Backslash')
    await h.until(async () => (await h.getSettings())?.sidebar === 'hidden', { what: 'sidebar hidden' })
    // ...and back again, the way Notion's does.
    await p.keyboard.press('ControlOrMeta+Backslash')
    await h.until(async () => (await h.getSettings())?.sidebar === 'expanded', { what: 'sidebar back' })
  })

  test('keyboard: shortcuts can be turned off, and a Mac’s Ctrl keys are left alone', async () => {
    const p = await h.youtube('/')
    const active = () => p.evaluate(() => document.activeElement?.className)
    if (process.platform === 'darwin') {
      await p.keyboard.press('Control+k')
      assert.notEqual(await active(), 'df-search-input')
    }
    await h.patchSettings({ shortcuts: false })
    await p.waitForSelector('#dumbify-root[data-shortcuts="off"]')
    await p.keyboard.press('ControlOrMeta+k')
    assert.notEqual(await active(), 'df-search-input')
    assert.equal(await p.locator('.df-kbd').first().isVisible(), false)
    await h.patchSettings({ shortcuts: true })
    await p.waitForSelector('#dumbify-root[data-shortcuts="on"]')
    await p.keyboard.press('ControlOrMeta+k')
    assert.equal(await active(), 'df-search-input')
  })

  test('pinning the drawer open brings back the sidebar last shown, icons-only included', async () => {
    await h.setSettings({ ...V2, sidebar: 'rail' })
    const p = await h.youtube('/')
    await p.waitForSelector('#dumbify-root[data-sidebar="rail"]')
    await p.keyboard.press('ControlOrMeta+Backslash')
    await p.waitForSelector('#dumbify-root[data-sidebar="hidden"]')
    await p.click('.df-drawer-btn')
    await p.waitForSelector('#dumbify-root.df-drawer-open')
    await p.locator('.df-sidebar-toggle').click()
    await h.until(async () => (await h.getSettings())?.sidebar === 'rail', { what: 'pinned as the rail' })
    assert.equal(await p.evaluate(() => document.querySelector('.df-main').inert), false)
  })

  test('keyboard: hiding the icons-only sidebar and showing it again brings back the icons', async () => {
    await h.setSettings({ ...V2, sidebar: 'rail' })
    const p = await h.youtube('/')
    await p.waitForSelector('#dumbify-root[data-sidebar="rail"]')
    await p.keyboard.press('ControlOrMeta+Backslash')
    await h.until(async () => (await h.getSettings())?.sidebar === 'hidden', { what: 'hidden' })
    // Even across a reload while it is hidden.
    await p.reload()
    await p.waitForSelector('#dumbify-root[data-sidebar="hidden"]')
    await p.keyboard.press('ControlOrMeta+Backslash')
    await h.until(async () => (await h.getSettings())?.sidebar === 'rail', { what: 'the rail, not the full sidebar' })
  })

  // A real click, with hit-testing: the scrim once sat above the drawer and swallowed
  // every click on its links, which a geometry check alone never noticed.
  for (const [label, viewport, settings] of [
    ['hidden sidebar, wide window', { width: 1280, height: 860 }, { sidebar: 'hidden' }],
    ['narrow window', { width: 390, height: 800 }, {}],
    ['hidden sidebar over a wallpaper', { width: 1280, height: 860 }, { sidebar: 'hidden', wallpaper: { source: 'preset', presetId: 'aurora' }, surface: 'glass' }],
  ]) {
    test(`drawer links can be clicked: ${label}`, async () => {
      await h.setSettings({ ...V2, ...settings })
      const p = await h.context.newPage()
      await p.setViewportSize(viewport)
      await p.goto('https://www.youtube.com/')
      await p.waitForSelector('.df-drawer-btn')
      if (settings.sidebar) await p.waitForSelector(`#dumbify-root[data-sidebar="${settings.sidebar}"]`)
      const sidebar = p.locator('.df-sidebar')
      // Closed: out of sight and out of the tab order (once any slide-out has finished).
      await h.until(async () => (await sidebar.evaluate((el) => getComputedStyle(el).visibility)) === 'hidden', { what: 'drawer closed' })
      await p.click('.df-drawer-btn')
      await h.until(async () => (await sidebar.evaluate((el) => getComputedStyle(el).visibility)) === 'visible', { what: 'drawer open' })
      await Promise.all([
        p.waitForURL(/\/feed\/history/),
        p.locator('.df-sidebar .df-nav-link', { hasText: 'History' }).click({ timeout: 5000 }),
      ])
    })
  }

  test('closing the drawer with Escape hands focus back to the menu button', async () => {
    await h.setSettings({ ...V2, sidebar: 'hidden' })
    const p = await h.youtube('/', { waitFor: '.df-drawer-btn' })
    await p.click('.df-drawer-btn')
    await h.until(async () => (await p.evaluate(() => !!document.activeElement?.closest('.df-sidebar'))), { what: 'focus in drawer' })
    await p.keyboard.press('Escape')
    await h.until(async () => (await p.evaluate(() => document.activeElement?.classList.contains('df-drawer-btn'))), { what: 'focus back' })
    assert.equal(await p.locator('.df-drawer-btn').getAttribute('aria-expanded'), 'false')
  })

  test('the open drawer keeps Tab to itself, and lets go when the window widens', async () => {
    await h.setSettings(V2)
    const p = await h.youtube('/')
    await p.setViewportSize({ width: 390, height: 800 })
    await p.click('.df-drawer-btn')
    await h.until(async () => (await p.evaluate(() => !!document.activeElement?.closest('.df-sidebar'))), { what: 'focus in drawer' })
    for (let i = 0; i < 20; i++) {
      await p.keyboard.press('Tab')
      assert.equal(await p.evaluate(() => !!document.activeElement?.closest('.df-main')), false, `Tab ${i} left the drawer`)
    }
    // Widened past the drawer, the page must not stay out of reach.
    await p.setViewportSize({ width: 1280, height: 800 })
    await h.until(async () => !(await p.evaluate(() => document.querySelector('.df-main').inert)), { what: 'page usable again' })
    assert.equal(await p.evaluate(() => document.getElementById('dumbify-root').classList.contains('df-drawer-open')), false)
  })

  test('Tab never walks into the closed drawer', async () => {
    await h.setSettings(V2)
    const p = await h.youtube('/')
    await p.setViewportSize({ width: 390, height: 800 })
    await p.waitForSelector('.df-drawer-btn')
    await h.until(async () => (await p.locator('.df-sidebar').evaluate((el) => getComputedStyle(el).visibility)) === 'hidden', { what: 'drawer closed' })
    await p.locator('.df-drawer-btn').focus()
    for (let i = 0; i < 12; i++) {
      await p.keyboard.press('Shift+Tab')
      assert.equal(await p.evaluate(() => !!document.activeElement?.closest('.df-sidebar')), false, `step ${i}`)
    }
  })

  test('the sidebar dark mode switch follows changes made elsewhere', async () => {
    const p = await h.youtube('/')
    const sw = p.locator('.df-sidebar-foot [role="switch"]')
    assert.equal(await sw.getAttribute('aria-checked'), 'false')
    await h.patchSettings({ mode: 'dark' })
    await h.until(async () => (await sw.getAttribute('aria-checked')) === 'true', { what: 'switch to follow' })
  })

  test('view menu: style, size and layout apply at once', async () => {
    const p = await h.youtube('/')
    await p.click('.df-topbar [aria-label="View options"]')
    const menu = p.locator('.df-menu')
    await menu.waitFor()
    await menu.locator('[data-font="serif"]').click()
    await menu.locator('[aria-label="Larger text"]').click()
    await menu.locator('label[title="Cards"]').click()
    await h.until(async () => {
      const s = await h.getSettings()
      return s?.font === 'serif' && s?.fontSize === 21 && s?.layout === 'cards'
    }, { what: 'menu choices saved' })
    await h.until(async () => (await rootVar(p, '--df-font-size')) === '21px')
    await p.keyboard.press('Escape')
    assert.equal(await menu.count(), 0)
  })

  test('high contrast: switches show, and only saved playlists are ticked', async () => {
    const p = await h.youtube('/')
    await p.emulateMedia({ forcedColors: 'active' })
    await p.click('.df-topbar [aria-label="View options"]')
    const style = (sel, prop) => p.locator(sel).first().evaluate((el, k) => getComputedStyle(el)[k], prop)
    assert.equal(await style('.df-menu .df-switch', 'outlineStyle'), 'solid')
    assert.equal(await style('.df-seg > label:has(:checked)', 'borderTopWidth'), '2px')
    // A date filter and the Save menu's own rows, without the pages that fill them.
    await p.evaluate(() => {
      document.getElementById('dumbify-content').insertAdjacentHTML('beforeend', '<button class="df-chip" aria-pressed="true">Today</button>')
      const row = (on) => `<button class="df-save-row ${on}"><span class="df-save-row-box"><svg class="df-icon"></svg></span></button>`
      document.getElementById('dumbify-content').insertAdjacentHTML('beforeend', row('') + row('df-save-row--on'))
    })
    assert.equal(await style('.df-chip', 'borderTopWidth'), '2px')
    assert.equal(await style('.df-save-row:not(.df-save-row--on) .df-icon', 'visibility'), 'hidden')
    assert.equal(await style('.df-save-row--on .df-icon', 'visibility'), 'visible')
  })

  test('on a right-to-left YouTube the menu stays on screen and rows keep their order', async () => {
    const p = await h.context.newPage()
    const videos = sampleVideos(3)
    videos[0].title = 'كيف تصنع الخبز 101'
    await p.route('https://www.youtube.com/', (r) => r.fulfill({
      contentType: 'text/html', body: homePage(videos).replace('<html>', '<html dir="rtl" lang="ar">'),
    }))
    await p.goto('https://www.youtube.com/')
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
    await p.click('.df-topbar [aria-label="View options"]')
    const menu = await p.locator('.df-menu').boundingBox()
    assert.ok(menu.x >= 0 && menu.x + menu.width <= 1280, `menu at ${menu.x}`)
    const x = (sel) => p.locator(sel).first().evaluate((el) => el.getBoundingClientRect().x)
    assert.ok(await x('.df-item-views') < await x('.df-item-date'))
    assert.equal(await p.locator('.df-item-title').first().evaluate((el) => getComputedStyle(el).unicodeBidi), 'plaintext')
  })

  test('view menu: one tab can go to normal YouTube and come back', async () => {
    const other = await h.youtube('/')
    const p = await h.youtube('/')
    await p.click('.df-topbar [aria-label="View options"]')
    await p.locator('.df-menu-item', { hasText: 'normal YouTube' }).click()
    await p.waitForSelector('.df-return')
    assert.equal(await p.locator('#dumbify-root').count(), 0)
    assert.equal(await p.locator('ytd-app').evaluate((el) => getComputedStyle(el).visibility), 'visible')
    // It holds on the tab's next page, and nowhere else.
    await p.goto('https://www.youtube.com/watch?v=vid00000000')
    await p.waitForSelector('.df-return')
    await other.reload()
    await other.waitForSelector('#dumbify-root .df-item-row')
    await p.click('.df-return')
    await p.waitForSelector('#dumbify-root .df-watch-title')
  })

  test('view menu: Dumbify can be turned off', async () => {
    const p = await h.youtube('/')
    await p.click('.df-topbar [aria-label="View options"]')
    await p.locator('.df-menu-item', { hasText: 'Turn Dumbify off' }).click()
    await p.waitForSelector('#dumbify-root', { state: 'detached' })
    assert.equal((await h.getSettings()).enabled, false)
    await h.setSettings(V2)
    await p.waitForSelector('#dumbify-root')
  })

  test('view menu: no wallpaper switch without a wallpaper, and a video’s own layouts on a video', async () => {
    const p = await h.youtube('/watch?v=vid00000000', { waitFor: '.df-watch-title' })
    await p.click('.df-topbar [aria-label="View options"]')
    const wall = p.locator('.df-menu [aria-label="Show wallpaper"]')
    assert.equal(await wall.isVisible(), false)
    await p.locator('.df-menu label[title="Theater"]').click()
    await h.until(async () => (await rootAttr(p, 'watch')) === 'theater', { what: 'theater' })
    assert.equal((await h.getSettings()).layout, 'list')
    await h.patchSettings({ wallpaper: { source: 'preset', presetId: 'dusk' } })
    await wall.waitFor()
  })

  test('Dark mode twice gives Auto back, and Full width twice gives Narrow back', async () => {
    await h.setSettings({ ...V2, mode: 'auto', pageWidth: 'narrow' })
    const p = await h.youtube('/')
    const saved = (key, value) => h.until(async () => (await h.getSettings())[key] === value, { what: `${key} ${value}` })
    const dark = p.locator('.df-sidebar-foot [role="switch"]')
    await h.until(async () => (await rootAttr(p, 'width')) === 'narrow', { what: 'narrow page' })
    await dark.click()
    await saved('mode', 'dark')
    await h.until(async () => (await rootAttr(p, 'scheme')) === 'dark')
    await dark.click()
    await saved('mode', 'auto')

    await p.click('.df-topbar [aria-label="View options"]')
    const full = p.locator('.df-menu [aria-label="Full page width"]')
    await full.click()
    await saved('pageWidth', 'full')
    await full.click()
    await saved('pageWidth', 'narrow')

    // A mode picked outright is not Auto, whatever came before.
    await h.patchSettings({ mode: 'light' })
    await h.until(async () => (await rootAttr(p, 'scheme')) === 'light')
    await dark.click()
    await saved('mode', 'dark')
    await h.until(async () => (await rootAttr(p, 'scheme')) === 'dark')
    await dark.click()
    await saved('mode', 'light')
  })

  test('view menu: a choice that could not be saved is not left marked', async () => {
    const p = await h.youtube('/')
    await p.click('.df-topbar [aria-label="View options"]')
    const picked = (title) => p.locator(`.df-menu label[title="${title}"] input`).evaluate((el) => el.checked)
    // An invalidated extension is how a save fails in a tab left open over an update.
    const cdp = await h.context.newCDPSession(p)
    const worlds = []
    cdp.on('Runtime.executionContextCreated', (e) => worlds.push(e.context))
    await cdp.send('Runtime.enable')
    const { id } = worlds.find((w) => w.origin.startsWith('chrome-extension://'))
    await cdp.send('Runtime.evaluate', { contextId: id, expression: 'chrome.storage.local.set = () => Promise.reject(new Error("no"))' })
    await p.locator('.df-menu label[title="Cards"]').click()
    await p.waitForSelector('.df-toast')
    assert.deepEqual([await picked('Cards'), await picked('List')], [false, true])
  })

  test('view menu: quick clicks on the size stepper are each a step', async () => {
    await h.setSettings({ ...V2, fontSize: 20 })
    const p = await h.youtube('/')
    await p.click('.df-topbar [aria-label="View options"]')
    const larger = p.locator('.df-menu [aria-label="Larger text"]')
    await larger.click()
    await larger.click()
    await larger.click()
    assert.equal(await p.locator('.df-stepper-value').textContent(), '23px', 'shown at once')
    await h.until(async () => (await h.getSettings())?.fontSize === 23, { what: 'three steps saved' })
    await h.until(async () => (await rootVar(p, '--df-font-size')) === '23px')
    assert.equal(await p.locator('.df-stepper-value').textContent(), '23px')
  })

  test('"All settings" opens one settings tab, reuses it, and leaves YouTube alone', async () => {
    const p = await h.youtube('/')
    const openSettings = async () => {
      await p.bringToFront()
      await p.click('.df-topbar [aria-label="View options"]')
      await p.locator('.df-menu-item', { hasText: 'All settings' }).click()
    }
    const settingsTabs = () => h.context.pages().filter((x) => x.url().includes('/src/options/index.html'))
    await openSettings()
    await h.until(() => settingsTabs().length === 1, { what: 'a settings tab' })
    await openSettings()
    await p.waitForTimeout(500)
    assert.equal(settingsTabs().length, 1, 'the open settings tab is reused')
    assert.equal(new URL(p.url()).hostname, 'www.youtube.com', 'the YouTube tab is untouched')
  })

  test('a channel name in a row goes to the channel; Ctrl-click opens it in a tab', async () => {
    const p = await h.youtube('/')
    await p.waitForSelector('.df-item-channel-link')
    const [tab] = await Promise.all([
      h.context.waitForEvent('page'),
      p.locator('.df-item-channel-link').first().click({ modifiers: ['ControlOrMeta'] }),
    ])
    await tab.waitForURL(/\/channel\/UC/)
    assert.equal(new URL(p.url()).pathname, '/')
    await Promise.all([p.waitForURL(/\/channel\/UC/), p.locator('.df-item-channel-link').first().click()])
  })

  async function pagedSubscriptions() {
    const p = await h.context.newPage()
    const videos = sampleVideos(61)
    const first = videos.slice(0, 30).map((v) => ({
      ...v, channel: videos[0].channel, channelId: videos[0].channelId, published: v.live ? '' : '2 hours ago',
    }))
    // Repeat a video, extend an existing group and add a new one before an existing one
    // (Yesterday after Today, City Lines before Workshop Notes).
    const later = videos.slice(31).map((v) => ({
      ...v, channel: videos[1].channel, channelId: videos[1].channelId, published: '1 day ago',
    }))
    const more = feedContinuation([first[29], { ...first[0], id: videos[30].id }, ...later])
    await p.route('**/feed/subscriptions', (r) => r.fulfill({
      contentType: 'text/html', body: subscriptionsPage(first, 'page-two'),
    }))
    await p.route('**/youtubei/**', (r) => r.fulfill({ json: more }))
    await p.goto('https://www.youtube.com/feed/subscriptions')
    const rows = p.locator('#df-feed .df-item-row:not(.df-skeleton)')
    await rows.nth(29).waitFor()
    return { p, rows }
  }

  for (const filter of ['All', 'Group by creator']) {
    test(`loading another subscriptions page keeps the focused link and updates groups (${filter})`, async () => {
      const { p, rows } = await pagedSubscriptions()
      if (filter !== 'All') await p.getByRole('button', { name: filter, exact: true }).click()
      await rows.first().focus()
      const focused = await rows.first().elementHandle()
      const sheet = p.locator('.df-sheet')
      const top = await sheet.evaluate((el) => { el.scrollTop = el.scrollHeight; return el.scrollTop })
      await h.until(async () => (await rows.count()) === 61, { what: 'second subscriptions page' })
      assert.ok(await focused.evaluate((el) => document.activeElement === el))
      // A new creator inserted above the viewport must not drag us straight to the next page.
      assert.equal(await sheet.evaluate((el) => el.scrollTop), top)
      const names = await p.locator('.df-date-group-header > span:first-child').allTextContents()
      const counts = await p.locator('.df-group-count').allTextContents()
      if (filter === 'All') {
        assert.deepEqual(names, ['Live now', 'Today', 'Yesterday'])
        assert.deepEqual(counts, ['1', '30', '30'])
      } else {
        assert.deepEqual(names, ['City Lines', 'Workshop Notes'])
        assert.deepEqual(counts, ['30', '31'])
        assert.deepEqual(await p.locator('.df-toolbar option').allTextContents(), ['Go to creator…', ...names])
      }
      // The range keeps the grouping, and includes today.
      await p.getByRole('button', { name: 'Since yesterday', exact: true }).click()
      assert.equal(await rows.count(), 61)
      assert.equal(await p.locator('.df-date-group-header').first().locator('span').first().textContent(), filter === 'All' ? 'Live now' : 'City Lines')
    })
  }

  test('subscriptions: each date filter includes the shorter ones', async () => {
    const p = await subscriptions(published(['2h ago', '1d ago', '5d ago', '3w ago', '2mo ago']))
    for (const [name, rows] of [['Today', 1], ['Since yesterday', 2], ['This week', 3], ['This month', 4], ['All', 5]]) {
      await p.getByRole('button', { name, exact: true }).click()
      assert.equal(await p.locator('.df-item-row').count(), rows, name)
    }
  })

  test('a date filter loads on until the feed is older than its range', async () => {
    const { p, rows } = await pagedSubscriptions()
    await p.getByRole('button', { name: 'Today', exact: true }).click()
    await p.locator('.df-sheet').evaluate((el) => { el.scrollTop = el.scrollHeight })
    await h.until(async () => (await p.locator('.df-item-row').count()) === 31, { what: 'the rest of today' })
    await p.getByRole('button', { name: 'All', exact: true }).click()
    assert.equal(await rows.count(), 61)
  })

  const published = (dates) => sampleVideos(dates.length).map((v, i) => ({ ...v, live: false, published: dates[i] }))
  const groupNames = (p) => p.locator('.df-date-group-header > span:first-child').allTextContents()

  async function subscriptions(videos, token, lang = '') {
    const p = await h.context.newPage()
    const body = subscriptionsPage(videos, token).replace('<html>', `<html lang="${lang}">`)
    await p.route('**/feed/subscriptions', (r) => r.fulfill({ contentType: 'text/html', body }))
    await p.goto('https://www.youtube.com/feed/subscriptions')
    await p.waitForSelector('.df-item-row:not(.df-skeleton)')
    return p
  }

  test('subscriptions: short dates are read, and a date that can’t be is never "Today"', async () => {
    const p = await subscriptions(published(['5m ago', '3h ago', '1d ago', '5d ago', '3w ago', 'Streamed 2mo ago', '2y ago', 'vor 3 Stunden']))
    assert.deepEqual(await groupNames(p), ['Today', 'Yesterday', 'Past week', 'Past month', 'Older', 'Unknown'])
    assert.deepEqual(await p.locator('.df-group-count').allTextContents(), ['2', '1', '1', '1', '2', '1'])
  })

  test('subscriptions: no date groups or filters when no date can be read', async () => {
    const p = await subscriptions(published(['vor 3 Stunden', 'hace 2 días', 'há 5 meses', '3 दिन पहले', '']))
    assert.equal(await p.locator('.df-item-row').count(), 5)
    assert.equal(await p.locator('.df-date-group-header').count(), 0)
    assert.equal(await p.getByRole('button', { name: 'Today', exact: true }).isVisible(), false)
  })

  test('subscriptions: only past dates in the page language count', async () => {
    const p = await subscriptions(published(['vor 3 Std.', 'in 3 Tagen', '2 Aufrufe', 'hace 2 días']), undefined, 'de')
    assert.deepEqual(await groupNames(p), ['Today', 'Unknown'])
    assert.deepEqual(await p.locator('.df-group-count').allTextContents(), ['1', '3'])
  })

  test('subscriptions: a past stream counts from its date in the page language', async () => {
    const p = await subscriptions(published(['hace 3 horas', 'Emitido hace 5 horas', 'Emitido hace 2 días', 'Emitido dentro de 2 días']), undefined, 'es')
    assert.deepEqual(await groupNames(p), ['Today', 'Past week', 'Unknown'])
    assert.deepEqual(await p.locator('.df-group-count').allTextContents(), ['2', '1', '1'])
  })

  for (const [lang, dates] of [
    ['de-DE', ['vor 3 Stunden', 'vor 1 Tag', 'vor 2 Tagen', 'vor 3 Wochen', 'vor 5 Monaten']],
    ['es', ['hace 3 horas', 'hace 1 día', 'hace 2 días', 'hace 3 semanas', 'hace 5 meses']],
    ['hi', ['3 घंटे पहले', '1 दिन पहले', '2 दिन पहले', '3 सप्ताह पहले', '5 महीने पहले']],
  ]) {
    test(`subscriptions: group and filter dates in the page language (${lang})`, async () => {
      const p = await subscriptions(published([...dates, '']), undefined, lang)
      assert.deepEqual(await groupNames(p), ['Today', 'Yesterday', 'Past week', 'Past month', 'Older', 'Unknown'])
      for (const [name, rows] of [['Today', 1], ['Since yesterday', 2], ['This week', 3], ['This month', 4], ['All', 6]]) {
        await p.getByRole('button', { name, exact: true }).click()
        assert.equal(await p.locator('.df-item-row').count(), rows, name)
      }
    })
  }

  test('subscriptions: live and scheduled streams come first, and count as today', async () => {
    const videos = published(['2h ago', '1d ago', '', ''])
    videos[2].live = true
    videos[3].startTime = Date.UTC(2027, 0, 5, 15) / 1000
    const p = await subscriptions(videos)
    assert.deepEqual(await groupNames(p), ['Live now', 'Scheduled', 'Today', 'Yesterday'])
    assert.match(await p.locator('.df-date-group').nth(1).locator('.df-item-date').textContent(), /^Scheduled for Jan \d, .*\d:\d\d/)
    await p.getByRole('button', { name: 'Today', exact: true }).click()
    assert.deepEqual(await groupNames(p), ['Live now', 'Scheduled', 'Today'])
  })

  test('subscriptions: a filter that finds nothing more stops loading', async () => {
    const page = (n, dates) => published(dates).map((v) => ({ ...v, id: `p${n}${v.id.slice(2)}` }))
    const p = await subscriptions(page(0, ['2h ago', ...Array(29).fill('')]), 'next')
    let asked = 0
    await p.route('**/youtubei/**', (r) => r.fulfill({ json: feedContinuation(page(++asked, Array(30).fill('')), 'next') }))
    await p.getByRole('button', { name: 'Today', exact: true }).click()
    await p.waitForTimeout(1500)
    assert.equal(await p.locator('.df-item-row').count(), 1)
    assert.ok(asked <= 2, `asked for ${asked} more pages`)
  })

  const CHANNEL = '/channel/UCworkshopnotes000000001'

  async function channel(path, options, respond) {
    const p = await h.context.newPage()
    await p.route('**/channel/**', (r) => r.fulfill({ contentType: 'text/html', body: channelPage(sampleVideos(30), options) }))
    await p.route('**/youtubei/**', (r) => r.fulfill({ json: respond?.(r.request().postDataJSON().continuation) ?? {} }))
    await p.goto(`https://www.youtube.com${path}`)
    await p.waitForSelector('.df-tab')
    return p
  }

  test('channel: Popular is YouTube’s own ranking, and pages on its own', async () => {
    const all = sampleVideos(90)
    const p = await channel(CHANNEL, { token: 'more-latest' }, (token) => ({
      popular: reloadedFeed(all.slice(20, 50), 'more-popular'),
      'more-popular': feedContinuation(all.slice(50, 60)),
      'more-latest': feedContinuation(all.slice(60, 90)),
    })[token])
    const rows = p.locator('.df-item-row:not(.df-skeleton)')
    const first = () => rows.first().getAttribute('href')
    const toEnd = () => p.locator('.df-sheet').evaluate((el) => { el.scrollTop = el.scrollHeight })
    await p.getByRole('tab', { name: 'Popular' }).click()
    await h.until(async () => await first() === `/watch?v=${all[20].id}`, { what: 'YouTube’s popular videos' })
    assert.equal(await rows.count(), 30)
    await toEnd()
    await h.until(async () => await rows.count() === 40, { what: 'more popular videos' })
    // Videos kept its own list, and its own place in it.
    await p.getByRole('tab', { name: 'Videos' }).click()
    assert.equal(await first(), `/watch?v=${all[0].id}`)
    assert.equal(await rows.count(), 30)
    await toEnd()
    await h.until(async () => await rows.count() === 60, { what: 'more of the latest videos' })
  })

  test('channel: a page of Videos that fails does not stop Popular', async () => {
    const all = sampleVideos(60)
    const p = await h.context.newPage()
    await p.route('**/channel/**', (r) => r.fulfill({ contentType: 'text/html', body: channelPage(all.slice(0, 30), { token: 'more-latest' }) }))
    await p.route('**/youtubei/**', (r) => {
      const { continuation } = r.request().postDataJSON()
      if (continuation === 'more-latest') return r.fulfill({ status: 500 })
      return r.fulfill({ json: continuation === 'popular' ? reloadedFeed(all.slice(0, 30), 'more') : feedContinuation(all.slice(30)) })
    })
    await p.goto(`https://www.youtube.com${CHANNEL}`)
    const rows = p.locator('.df-item-row:not(.df-skeleton)')
    const toEnd = () => p.locator('.df-sheet').evaluate((el) => { el.scrollTop = el.scrollHeight })
    await rows.nth(29).waitFor()
    await toEnd()
    await p.getByText('Couldn’t load more.').waitFor({ timeout: 5000 })
    await p.getByRole('tab', { name: 'Popular' }).click()
    await p.getByText('Couldn’t load more.').waitFor({ state: 'hidden', timeout: 5000 })
    await toEnd()
    await rows.nth(59).waitFor({ timeout: 5000 })
  })

  for (const [why, chips] of [['has no chip', false], ['fails', true]]) {
    test(`channel: Popular sorts what is loaded when YouTube’s ${why}`, async () => {
      const p = await channel(CHANNEL, { chips })
      await p.getByRole('tab', { name: 'Popular' }).click()
      await p.waitForSelector('.df-item-row:not(.df-skeleton)')
      const views = (await p.locator('.df-item-views').allTextContents()).map(parseFloat)
      assert.equal(views.length, 30)
      assert.deepEqual(views.slice(1), views.slice(1).sort((a, b) => b - a))
    })
  }

  test('channel: a link to About or Playlists opens that tab', async () => {
    // Cards lay the list out as a grid, which must not show it under About.
    await h.patchSettings({ layout: 'cards' })
    for (const [path, tab, there, hidden] of [
      ['about', 'About', '.df-channel-about', '#df-feed'],
      ['playlists', 'Playlists', '.df-empty', '.df-channel-about'],
    ]) {
      const p = await channel(`${CHANNEL}/${path}`)
      await p.locator(there).waitFor({ timeout: 5000 })
      assert.equal(await p.getByRole('tab', { selected: true }).textContent(), tab)
      assert.equal(await p.locator(hidden).isVisible(), false)
    }
  })

  test('channel: unsubscribing offers an Undo', async () => {
    const p = await channel(CHANNEL)
    const calls = []
    p.on('request', (r) => { if (r.url().includes('/subscription/')) calls.push(new URL(r.url()).pathname.split('/').pop()) })
    // Screen readers skip a status that arrives together with its text.
    assert.equal(await p.locator('#dumbify-root > [role="status"]').count(), 1)
    await p.getByRole('button', { name: 'Unsubscribe from Workshop Notes' }).click()
    await p.locator('.df-toast', { hasText: 'Unsubscribed from Workshop Notes' }).waitFor({ timeout: 5000 })
    assert.equal(await p.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Subscribe to Workshop Notes')
    await p.locator('.df-toast', { hasText: 'Unsubscribed from Workshop Notes' }).getByRole('button', { name: 'Undo' }).click({ timeout: 5000 })
    await p.getByRole('button', { name: 'Unsubscribe from Workshop Notes' }).waitFor()
    await h.until(() => calls.length === 2, { what: 'both requests' })
    assert.deepEqual(calls, ['unsubscribe', 'subscribe'])
    assert.equal(await p.locator('.df-toast').count(), 0)
    assert.equal(await p.locator('script[type="speculationrules"]').count(), 0, 'pages fetched before the change are dropped')
  })

  test('a row says how much of the video is left, or that it was watched', async () => {
    const videos = published(['2h ago', '3h ago', '4h ago']).map((v, i) => ({ ...v, duration: '1:00:00', progress: [100, 75, 0][i] }))
    const p = await subscriptions(videos)
    const metas = await p.locator('.df-item-meta').allInnerTexts()
    assert.match(metas[0], /2h ago\s*Watched$/)
    assert.match(metas[1], /3h ago\s*15 min left$/)
    assert.match(metas[2], /4h ago$/)
    // In the table it goes under the title, and the length keeps its place.
    await h.patchSettings({ layout: 'table' })
    await p.waitForSelector('#dumbify-root[data-layout="table"]')
    const row = p.locator('.df-item-row').first()
    const top = (sel) => row.locator(sel).evaluate((el) => el.getBoundingClientRect().top)
    assert.ok(await top('.df-item-progress') > await top('.df-item-title'))
    assert.ok(await top('.df-item-duration') < await top('.df-item-progress'))
  })

  test('lists are lists, and titles are headings, for screen readers', async () => {
    const lists = async (path) => {
      const p = await h.youtube(path)
      await p.waitForSelector('.df-item-row:not(.df-skeleton)')
      const all = p.locator('#dumbify-content').getByRole('list')
      return { p, sizes: await Promise.all((await all.all()).map((l) => l.locator(':scope > [role="listitem"]').count())) }
    }
    const home = await lists('/')
    assert.deepEqual(home.sizes, [18])
    assert.equal(await home.p.getByRole('listitem').first().getByRole('link').first().getByRole('heading', { level: 3 }).count(), 1)
    // The Shorts of one day are one item of its list, and a closed list of their own.
    assert.deepEqual((await lists('/feed/history')).sizes, [4, 4, 4])
  })

  test('requests act as the account and brand channel YouTube is switched to', async () => {
    const p = await h.context.newPage()
    const cfg = '"SESSION_INDEX":"2","DELEGATED_SESSION_ID":"brand-1","INNERTUBE_API_KEY"'
    const html = homePage(sampleVideos(), 'page-two').replace('"INNERTUBE_API_KEY"', cfg)
    // Once with the config in the page's markup, once only in its script's memory, which
    // the background worker reads.
    for (const body of [html, html.replace('ytcfg.set({', 'ytcfg.set (JSON.parse(JSON.stringify({').replace('});</script>', '})));</script>')]) {
      await p.route('https://www.youtube.com/', (r) => r.fulfill({ contentType: 'text/html', body }))
      const [req] = await Promise.all([p.waitForRequest('**/youtubei/**'), (async () => {
        await p.goto('https://www.youtube.com/')
        await p.waitForSelector('.df-item-row:not(.df-skeleton)')
        await p.locator('.df-sheet').evaluate((el) => { el.scrollTop = el.scrollHeight })
      })()])
      assert.equal(req.headers()['x-goog-authuser'], '2')
      assert.equal(req.headers()['x-goog-pageid'], 'brand-1')
    }
  })

  test('history groups by day, counts each day, and bundles Shorts without numbering them', async () => {
    const p = await h.youtube('/feed/history')
    await p.waitForSelector('.df-date-group')
    assert.equal(await p.locator('.df-date-group').count(), 3)
    assert.match(await p.locator('.df-date-group-header').first().innerText(), /^Today\s+6$/)
    assert.equal(await p.locator('.df-date-group-header .df-group-count').first().textContent(), '6')
    const bundle = p.locator('.df-shorts-bundle')
    assert.equal(await bundle.count(), 1)
    assert.equal(await bundle.locator('.df-shorts-count').textContent(), '3 shorts')
    await bundle.locator('summary').click()
    assert.equal(await bundle.locator('.df-shorts-items .df-item-row').count(), 3)
    // Shorts carry the mark instead of a number and do not advance the count.
    const increments = await p.locator('.df-date-group').first().locator('.df-item-row')
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).counterIncrement))
    assert.deepEqual(increments, ['df-item 1', 'none', 'none', 'none', 'none', 'df-item 1', 'df-item 1'])
  })

  test('search shows the featured channel and other channels as cards', async () => {
    const p = await h.youtube('/results?search_query=joinery')
    await p.waitForSelector('.df-channel-banner')
    assert.match(await p.locator('.df-channel-banner .df-channel-card-name').textContent(), /Workshop Notes/)
    assert.equal(await p.locator('.df-channel-banner .df-verified').count(), 1)
    assert.equal(await p.locator('#df-feed .df-channel-card').count(), 1)
    assert.equal(await p.locator('.df-crumbs-label').textContent(), 'joinery')
    assert.equal(await p.title(), 'joinery · Search · Dumbify')
  })

  test('search and playlist pages use the copy YouTube already sent', async () => {
    const p = await h.context.newPage()
    const again = []
    p.on('request', (r) => { if (r.resourceType() === 'fetch') again.push(r.url()) })
    await p.route('**/playlist?list=PLevening*', (r) => r.fulfill({ contentType: 'text/html', body: playlistPage() }))
    for (const path of ['/results?search_query=dry+joinery&sp=EgIIAw%253D%253D', '/playlist?list=PLevening']) {
      await p.goto(`https://www.youtube.com${path}`)
      await p.waitForSelector('#df-feed .df-item-row:not(.df-skeleton)')
    }
    assert.equal(await p.locator('.df-page-title').textContent(), 'Evening watching')
    assert.deepEqual(again, [])
  })

  test('a search link keeps its filter when the results are asked for again', async () => {
    const p = await h.context.newPage()
    // A page with no results of its own, so they have to be fetched.
    await p.route(/\/results\?(?!.*df=)/, (r) => r.fulfill({ contentType: 'text/html', body: homePage([]) }))
    const [req] = await Promise.all([
      p.waitForRequest(/\/results\?.*df=/),
      p.goto('https://www.youtube.com/results?search_query=joinery&sp=EgIIAw%253D%253D'),
    ])
    assert.equal(new URL(req.url()).searchParams.get('sp'), 'EgIIAw%3D%3D')
  })

  test('a page that fails to load says so, and Try again loads it', async () => {
    const p = await h.context.newPage()
    p.setDefaultTimeout(5000)
    const empty = { contentType: 'text/html', body: homePage([]) }
    for (const path of ['/', '/feed/subscriptions', '/feed/playlists', '/results?search_query=joinery', '/playlist?list=PLevening', '/channel/UCworkshopnotes000000001']) {
      await p.unrouteAll()
      let online = false
      await p.route('https://www.youtube.com/**', (r) => {
        if (r.request().resourceType() === 'document') return r.fulfill(empty)
        if (!online) return r.abort()
        return r.request().url().includes('/youtubei/') ? r.fulfill({ json: {} }) : r.fulfill(empty)
      })
      await p.goto(`https://www.youtube.com${path}`)
      await p.waitForSelector('#df-feed .df-empty')
      assert.equal(await p.locator('.df-empty-title').textContent(), 'Couldn’t load this', path)
      online = true
      await p.getByRole('button', { name: 'Try again' }).click()
      await h.until(async () => (await p.locator('.df-empty-title').textContent()) !== 'Couldn’t load this', { what: `${path} to load` })
      assert.equal(await p.locator('#df-feed[aria-busy]').count(), 0)
    }
  })

  test('a channel’s playlists that fail to load can be asked for again', async () => {
    const p = await h.context.newPage()
    p.setDefaultTimeout(5000)
    let online = false
    await p.route('**/channel/**', (r) => (!online && r.request().url().includes('/playlists') ? r.abort() : r.fulfill({ contentType: 'text/html', body: homePage() })))
    await p.goto('https://www.youtube.com/channel/UCworkshopnotes000000001')
    await p.getByRole('tab', { name: 'Playlists' }).click()
    await p.locator('.df-empty-title', { hasText: 'Couldn’t load this' }).waitFor()
    online = true
    await p.getByRole('button', { name: 'Try again' }).click()
    await p.locator('.df-empty-title', { hasText: 'No playlists to show' }).waitFor()
  })

  test('a list shows its next page loading, and can try again when that fails', async () => {
    const p = await h.context.newPage()
    p.setDefaultTimeout(5000)
    const [first, later] = [sampleVideos(30).slice(0, 20), sampleVideos(30).slice(20)]
    for (const [path, body, more] of [
      ['/', homePage(first, 'page-two'), feedContinuation(later)],
      ['/results?search_query=joinery', searchPage('joinery', first, 'page-two'), searchContinuation(later)],
    ]) {
      await p.unrouteAll()
      const asked = []
      let online = false
      let release
      const held = new Promise((resolve) => { release = resolve })
      await p.route(`https://www.youtube.com${path}`, (r) => r.fulfill({ contentType: 'text/html', body }))
      await p.route('**/youtubei/**', async (r) => {
        await held
        asked.push(r.request().postDataJSON().continuation)
        return online ? r.fulfill({ json: more }) : r.abort()
      })
      await p.goto(`https://www.youtube.com${path}`)
      const rows = p.locator('#df-feed .df-item-row:not(.df-skeleton)')
      await rows.first().waitFor()
      const scroll = (to) => p.locator('.df-sheet').evaluate((el, end) => { el.scrollTop = end ? el.scrollHeight : 0 }, to)
      await scroll(true)
      await p.locator('#df-feed > .df-skeleton').nth(1).waitFor({ state: 'attached' })
      release()
      const again = p.getByRole('button', { name: 'Try again' })
      await again.waitFor()
      await scroll(false)
      await scroll(true)
      assert.equal(await rows.count(), 20)
      online = true
      await again.press('Enter')
      await h.until(async () => (await rows.count()) === 30, { what: 'the page that failed', timeout: 5000 })
      assert.deepEqual(asked, ['page-two', 'page-two'])
      assert.ok(await rows.nth(19).evaluate((el) => el === document.activeElement))
      assert.equal(await again.count(), 0)
      assert.equal(await p.locator('#df-feed .df-skeleton').count(), 0)
    }
  })

  test('a list says when it has ended, unless it was empty', async () => {
    const p = await h.context.newPage()
    p.setDefaultTimeout(5000)
    const foot = p.locator('.df-list-foot')
    await p.route('https://www.youtube.com/', (r) => r.fulfill({ contentType: 'text/html', body: homePage(sampleVideos(), 'page-two') }))
    await p.route('**/youtubei/**', (r) => r.fulfill({ json: feedContinuation(sampleVideos(30).slice(18)) }))
    await p.goto('https://www.youtube.com/')
    await p.locator('#df-feed .df-item-row:not(.df-skeleton)').nth(17).waitFor()
    assert.equal(await foot.textContent(), '')
    await p.locator('.df-sheet').evaluate((el) => { el.scrollTop = el.scrollHeight })
    await foot.getByText('That’s everything').waitFor()
    assert.equal(await p.locator('#df-feed > .df-item > .df-item-row').count(), 30)

    await p.goto('https://www.youtube.com/results?search_query=')
    await p.waitForSelector('#df-feed .df-empty')
    assert.equal(await foot.isVisible(), false)
  })

  // Opens the nth row shown and comes Back, by which time YouTube would send other videos.
  async function openAndGoBack(p, path, n, returnBody = homePage(sampleVideos(40).slice(35))) {
    const rows = p.locator('#df-feed .df-item-row:not(.df-skeleton):visible')
    const row = rows.nth(n)
    await row.scrollIntoViewIfNeeded()
    const place = () => p.evaluate(() => ({
      titles: [...document.querySelectorAll('#df-feed .df-item-title')].map((el) => el.textContent),
      scroll: document.querySelector('.df-sheet').scrollTop,
    }))
    const before = await place()
    await Promise.all([p.waitForURL(/\/watch|\/playlist\?/), row.click()])
    await p.route(`https://www.youtube.com${path}`, (r) => r.fulfill({ contentType: 'text/html', body: returnBody }))
    await p.goBack()
    await rows.first().waitFor()
    const after = await place()
    // The browser rounds a position between two pixels either way.
    if (Math.abs(after.scroll - before.scroll) <= 1) after.scroll = before.scroll
    return { before, after }
  }

  test('Back returns to the same list, at the same place, and it can go on from there', async () => {
    const p = await h.context.newPage()
    p.setDefaultTimeout(5000)
    const videos = sampleVideos(60).map((v, i) => ({ ...v, title: `Video ${i}` }))
    const asked = []
    await p.route('https://www.youtube.com/', (r) => r.fulfill({ contentType: 'text/html', body: homePage(videos.slice(0, 20), 'page-two') }))
    await p.route('**/youtubei/**', (r) => {
      const { continuation } = r.request().postDataJSON()
      asked.push(continuation)
      return r.fulfill({ json: continuation === 'page-two' ? feedContinuation(videos.slice(20, 40), 'page-three') : feedContinuation(videos.slice(40)) })
    })
    await p.goto('https://www.youtube.com/')
    const rows = p.locator('#df-feed .df-item-row:not(.df-skeleton)')
    await rows.nth(19).waitFor()
    await rows.nth(19).scrollIntoViewIfNeeded()
    await rows.nth(39).waitFor()
    const { before, after } = await openAndGoBack(p, '/', 24)
    assert.ok(before.scroll > 0)
    assert.deepEqual(after, before)
    await p.locator('.df-sheet').evaluate((el) => { el.scrollTop = el.scrollHeight })
    await rows.nth(59).waitFor()
    assert.deepEqual(asked, ['page-two', 'page-three'])

    // Another visit to the same address is a new list, and so is a reload.
    await p.goto('https://www.youtube.com/watch?v=vid00000001')
    await p.goto('https://www.youtube.com/')
    await rows.first().waitFor()
    assert.equal(await rows.count(), 5)
    await p.goBack()
    await p.goBack()
    await rows.nth(59).waitFor()
    await p.reload()
    await rows.first().waitFor()
    assert.equal(await rows.count(), 5)
  })

  test('Back keeps the filter, the channel tab and an open Shorts bundle', async () => {
    const p = await h.context.newPage()
    p.setDefaultTimeout(5000)
    await p.goto('https://www.youtube.com/feed/subscriptions')
    const chosen = p.locator('.df-chip[aria-pressed="true"]')
    await p.getByRole('button', { name: 'Since yesterday', exact: true }).click()
    await p.getByRole('button', { name: 'Group by creator', exact: true }).click()
    let trip = await openAndGoBack(p, '/feed/subscriptions', 1)
    assert.deepEqual(await chosen.allTextContents(), ['Since yesterday', 'Group by creator'])
    assert.deepEqual(trip.after, trip.before)

    await p.goto('https://www.youtube.com/channel/UCworkshopnotes000000001/videos')
    await p.unrouteAll()
    await p.route('**/channel/**', (r) => r.fulfill({ contentType: 'text/html', body: homePage() }))
    await p.reload()
    await p.getByRole('tab', { name: 'Popular' }).click()
    trip = await openAndGoBack(p, '/channel/UCworkshopnotes000000001/videos', 3)
    assert.equal(await p.locator('.df-tab[aria-selected="true"]').textContent(), 'Popular')
    assert.deepEqual(trip.after, trip.before)

    await p.goto('https://www.youtube.com/feed/history')
    await p.locator('.df-shorts-summary').first().click()
    trip = await openAndGoBack(p, '/feed/history', 3)
    assert.equal(await p.locator('.df-shorts-bundle[open]').count(), 1)
    assert.deepEqual(trip.after, trip.before)
  })

  test('Back keeps YouTube’s Popular list, and the tab an address opened', async () => {
    const all = sampleVideos(90).map((v, i) => ({ ...v, title: `Video ${i}` }))
    const asked = []
    const p = await channel(`${CHANNEL}/playlists`, { token: 'more-latest' }, (token) => {
      asked.push(token)
      return {
        popular: reloadedFeed(all.slice(30, 60), 'more-popular'),
        'more-popular': feedContinuation(all.slice(60, 80), 'last-popular'),
        'more-latest': feedContinuation(all.slice(80, 90)),
      }[token]
    })
    p.setDefaultTimeout(5000)
    const tab = p.locator('.df-tab[aria-selected="true"]')
    assert.equal(await tab.textContent(), 'Playlists')
    await p.getByRole('tab', { name: 'Popular' }).click()
    const rows = p.locator('#df-feed .df-item-row:not(.df-skeleton)')
    await p.getByText('Video 30', { exact: true }).waitFor()
    await rows.nth(29).scrollIntoViewIfNeeded()
    await rows.nth(49).waitFor()
    const { before, after } = await openAndGoBack(p, `${CHANNEL}/playlists`, 35)
    assert.equal(await tab.textContent(), 'Popular')
    assert.ok(before.scroll > 0)
    assert.deepEqual(after, before)
    assert.deepEqual(asked, ['popular', 'more-popular'])
    // Videos still goes on from its own place.
    await p.getByRole('tab', { name: 'Videos' }).click()
    await p.locator('.df-sheet').evaluate((el) => { el.scrollTop = el.scrollHeight })
    await rows.nth(39).waitFor()
    assert.equal(asked.at(-1), 'more-latest')

    await p.goto(`https://www.youtube.com${CHANNEL}/about`)
    await p.locator('.df-channel-about').waitFor()
    await p.goto('https://www.youtube.com/')
    await p.goBack()
    await p.locator('.df-channel-about').waitFor()
    assert.equal(await tab.textContent(), 'About')
  })

  test('Back never shows a list that belongs to another account', async () => {
    const p = await h.context.newPage()
    p.setDefaultTimeout(5000)
    await p.goto('https://www.youtube.com/')
    await p.waitForSelector('#df-feed .df-item-row:not(.df-skeleton)')
    const body = homePage(sampleVideos(4)).replace('user-1||', 'user-2||')
    const { after } = await openAndGoBack(p, '/', 6, body)
    assert.equal(after.titles.length, 4)
  })

  test('watch page: split layout puts comments beside the video', async () => {
    await h.setSettings({ ...V2, watchLayout: 'split' })
    const p = await h.youtube('/watch?v=vid00000000', { waitFor: '.df-watch-title' })
    await p.waitForSelector('.df-watch-side .df-comments')
    const cols = await p.locator('.df-watch-layout').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)
    assert.equal(cols, 2)
    assert.equal(await p.locator('.df-watch-title').textContent(), 'The quiet genius of Japanese joinery')
    // No switch that could only empty the column; the video gets the room.
    assert.equal(await p.locator('.df-comments-btn').isVisible(), false)
    const video = await p.locator('.df-player').boundingBox()
    assert.ok(video.width >= 600, `video is ${video.width}px wide at 1280`)
  })

  test('a /live/ link opens the stream, at its time', async () => {
    const p = await h.context.newPage()
    await p.goto('https://www.youtube.com/live/vid00000000?t=90')
    await p.waitForSelector('.df-watch-title')
    assert.equal(new URL(p.url()).pathname + new URL(p.url()).search, '/watch?v=vid00000000&t=90')
  })

  test('moving away from a video without a page load reloads, so the new page has its own data', async () => {
    const p = await h.youtube('/watch?v=vid00000000', { waitFor: '.df-watch-title' })
    await p.evaluate(() => {
      window.__sameDocument = true
      history.pushState({}, '', '/')
      window.dispatchEvent(new Event('yt-navigate-finish'))
    })
    await p.waitForFunction(() => !window.__sameDocument)
    await p.waitForSelector('#df-feed > .df-item > .df-item-row:not(.df-skeleton)')
    assert.equal(await p.locator('#df-feed > .df-item > .df-item-row').count(), 18)
  })

  test('signed out: a hidden video never plays, and normal YouTube is one click away', async () => {
    const p = await h.context.newPage()
    await p.route('**/watch?*', (r) => r.fulfill({
      contentType: 'text/html', body: watchPage().replace('"LOGGED_IN":true', '"LOGGED_IN":false'),
    }))
    await p.goto('https://www.youtube.com/watch?v=vid00000000')
    await p.waitForSelector('.df-signin')
    const paused = await p.evaluate(async () => {
      const c = document.createElement('canvas')
      c.getContext('2d')
      const v = document.querySelector('video')
      v.muted = true
      v.srcObject = c.captureStream(5)
      v.play().catch(() => {})
      await new Promise((r) => setTimeout(r, 300))
      return v.paused
    })
    assert.equal(paused, true)
    await p.click('.df-signin button')
    await p.waitForSelector('.df-return')
    assert.equal(await p.locator('.df-signin').count(), 0)
  })

  test('a page with no view says so, and opens in normal YouTube', async () => {
    const p = await h.youtube('/hashtag/joinery', { waitFor: '.df-404' })
    assert.equal(await p.locator('.df-404-msg').textContent(), 'Dumbify has no view for this page')
    assert.equal(await p.locator('.df-404 a').getAttribute('href'), '/')
    await p.click('.df-404 button')
    await p.waitForSelector('.df-return')
    assert.equal(new URL(p.url()).pathname, '/hashtag/joinery')
  })

  test('a new install is dark on a dark system; an update from 2.0 stays light', async () => {
    await h.sw.evaluate(() => chrome.storage.local.clear())
    const p = await h.context.newPage()
    await p.emulateMedia({ colorScheme: 'dark' })
    await p.goto('https://www.youtube.com/')
    await p.waitForSelector('#dumbify-root[data-scheme="dark"]')
    await h.sw.evaluate(() => chrome.runtime.onInstalled.dispatch({ reason: 'update', previousVersion: '2.0.0' }))
    await p.waitForSelector('#dumbify-root[data-scheme="light"]')
    assert.equal((await h.getSettings()).mode, 'light')
  })

  test('installing reloads the YouTube tabs already open; an update leaves them alone', async () => {
    const p = await h.youtube('/')
    await p.evaluate(() => { window.__sameDocument = true })
    const install = (reason) => h.sw.evaluate((r) => chrome.runtime.onInstalled.dispatch({ reason: r }), reason)
    await install('update')
    await p.waitForTimeout(400)
    assert.equal(await p.evaluate(() => window.__sameDocument), true)
    await install('install')
    await p.waitForFunction(() => !window.__sameDocument)
    await p.waitForSelector('#dumbify-root .df-item-row')
  })

  test('a popped-out player is left to YouTube', async () => {
    // Pop-out extensions open /embed/<id> in a window of its own; the reading view took
    // it over and sent it to the home page (#68).
    for (const path of ['/embed/vid00000000', '/watch_popup?v=vid00000000']) {
      const p = await h.youtube(path, { waitFor: '#movie_player' })
      await p.waitForTimeout(500)
      assert.ok(p.url().endsWith(path))
      assert.equal(await p.locator('#dumbify-root').count(), 0)
      await p.close()
    }
  })

  test('watch page: in split, the comments keep their distance from the playlist', async () => {
    await h.setSettings({ ...V2, watchLayout: 'split' })
    const p = await h.youtube('/watch?v=vid00000000&list=PLe2e00000', { waitFor: '.df-watch-title' })
    await p.waitForSelector('.df-watch-side .df-playlist-panel + .df-comments')
    const [panel, comments] = await p.evaluate(() => ['.df-playlist-panel', '.df-watch-side .df-comments']
      .map((sel) => document.querySelector(sel).getBoundingClientRect()).map((r) => ({ top: r.top, bottom: r.bottom })))
    assert.ok(comments.top - panel.bottom >= 16, `gap is ${comments.top - panel.bottom}px`)
  })

  test('watch page: widening a narrow window into split fills the side column', async () => {
    await h.setSettings({ ...V2, watchLayout: 'split' })
    const p = await h.youtube('/watch?v=vid00000000', { waitFor: '.df-watch-title' })
    await p.setViewportSize({ width: 900, height: 860 })
    await p.goto('https://www.youtube.com/watch?v=vid00000000')
    await p.waitForSelector('.df-watch-title')
    // Too narrow to sit side by side: the switch is there, and comments wait for it.
    await p.waitForSelector('.df-comments-btn', { state: 'visible' })
    assert.equal(await p.locator('.df-comments').count(), 0)
    await p.setViewportSize({ width: 1280, height: 860 })
    await p.waitForSelector('.df-watch-side .df-comments')
  })

  // Opens a watch page whose comments answer from `answers`, keyed by continuation token or
  // endpoint. Each is a body, null for a failed request, or a function returning either.
  async function comments(answers) {
    const p = await h.youtube('/', { waitFor: null })
    p.setDefaultTimeout(5000)
    const asked = []
    await p.route('**/youtubei/v1/**', async (route) => {
      const { continuation, commentText } = route.request().postDataJSON()
      const key = continuation ?? new URL(route.request().url()).pathname.split('/').pop()
      asked.push(commentText ? `${key}: ${commentText}` : key)
      const answer = typeof answers[key] === 'function' ? await answers[key]() : answers[key]
      if (answer === null) return route.fulfill({ status: 500, body: '' })
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer ?? {}) })
    })
    await p.goto('https://www.youtube.com/watch?v=vid00000000')
    await p.click('.df-comments-btn')
    return { p, asked, text: (sel) => p.locator(sel).allTextContents() }
  }
  const FIVE = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, text: `Comment ${i}`, replies: 2 }))
  const focused = (p) => p.evaluate(() => document.activeElement.closest('.df-comment, .df-comment-composer')?.textContent ?? document.activeElement.tagName)
  const thread = (p, i) => p.locator('.df-comment-list > .df-comment').nth(i)

  test('watch page: comments closed while loading are there when reopened (#78)', async () => {
    let arrive
    const { p, asked, text } = await comments({ comments: () => new Promise((r) => { arrive = () => r(commentsPage(FIVE)) }) })
    await p.waitForSelector('text=Loading comments…')
    await h.until(() => arrive, { what: 'the request' })
    await p.click('.df-comments-btn')
    arrive()
    await p.waitForSelector('.df-comment', { state: 'attached' })
    await p.click('.df-comments-btn')
    assert.deepEqual(await text('.df-comment-text'), FIVE.map((c) => c.text))
    assert.deepEqual(asked.filter((a) => a === 'comments'), ['comments'])
  })

  test('watch page: what is being typed outlives a failed post and other changes (#79)', async () => {
    const { p, text } = await comments({ comments: commentsPage(FIVE), create_comment: null, 'replies-c1': commentsPage([{ id: 'r1', text: 'A reply' }], { reply: true }) })
    await thread(p, 0).locator('text=Reply').click()
    await p.keyboard.type('half a thought')
    await thread(p, 1).locator('.df-comment-replies-toggle').click()
    await p.waitForSelector('text=A reply')
    await p.fill('.df-comment-composer textarea', 'A long comment')
    await p.click('.df-comment-composer button')
    await p.waitForSelector('text=Couldn’t post')
    assert.deepEqual(await text('.df-comments [role="status"]'), ['Couldn’t post'])
    assert.equal(await p.inputValue('.df-comment-composer textarea'), 'A long comment')
    // Closing the comments, or the box itself, keeps it as well.
    for (const again of [p.locator('.df-comments-btn'), thread(p, 0).locator('.df-comment-actions button').last()]) {
      await again.click()
      await again.click()
    }
    assert.equal(await p.inputValue('.df-comment-reply-box textarea'), 'half a thought')
    assert.equal((await text('.df-comment-text')).length, 6)
  })

  test('watch page: an answer to a reply shows in the thread, with the focus beside it (#80, #94)', async () => {
    const { p, asked, text } = await comments({ comments: commentsPage(FIVE), 'replies-c4': commentsPage([{ id: 'r1', text: 'A reply' }], { reply: true }), create_comment_reply: { ok: 1 } })
    const toggle = thread(p, 4).locator('.df-comment-replies-toggle')
    await toggle.focus()
    await p.keyboard.press('Enter')
    await p.waitForSelector('text=A reply')
    assert.equal(await toggle.evaluate((el) => el === document.activeElement), true)
    assert.equal(await toggle.textContent(), 'Hide replies')
    const reply = p.locator('.df-comment-reply')
    await reply.locator('.df-comment-actions button').last().click()
    await p.keyboard.type('I agree')
    await p.keyboard.press('Control+Enter')
    await p.waitForSelector('.df-comment-reply >> nth=1')
    assert.deepEqual(await text('.df-comments [role="status"]'), ['Reply posted'])
    assert.deepEqual(await text('.df-comment-replies .df-comment-text'), ['I agree', 'A reply'])
    assert.match(await focused(p), /A reply/)
    assert.equal(await p.locator('.df-comment-reply-box').count(), 0)
    assert.deepEqual(asked.filter((a) => a.startsWith('create')), ['create_comment_reply: I agree'])
  })

  test('watch page: a failed request for comments or replies can be tried again (#78, #81)', async () => {
    const once = (body) => { let failed = false; return () => failed ? body : (failed = true, null) }
    const { p, text } = await comments({
      comments: once(commentsPage(FIVE.slice(0, 3), { token: 'more' })),
      more: once(commentsPage(FIVE.slice(3))),
      'replies-c0': once(commentsPage([{ id: 'r1', text: 'A reply' }], { reply: true })),
    })
    const retry = async (what, then) => {
      await p.waitForSelector(`text=Couldn’t load ${what}.`)
      await p.locator('text=Try again').click()
      await p.waitForSelector(`text=${then}`)
    }
    await retry('comments', 'Comment 2')
    await p.click('text=More comments')
    await retry('comments', 'Comment 4')
    await thread(p, 0).locator('.df-comment-replies-toggle').click()
    await retry('replies', 'A reply')
    assert.equal((await text('.df-comment-text')).length, 6)
  })

  test('watch page: a video nobody has commented on says so', async () => {
    const { p } = await comments({ comments: commentsPage([]), create_comment: { ok: 1 } })
    await p.waitForSelector('text=No comments yet. Start the conversation.')
    assert.match(await p.locator('.df-comment-composer button').getAttribute('title'), /^Post \((⌘|Ctrl )Enter\)$/)
    await p.fill('.df-comment-composer textarea', 'First')
    await p.click('.df-comment-composer button')
    await p.waitForSelector('text=Posted')
    assert.equal(await p.locator('text=No comments yet').count(), 0)
  })

  test('watch page: times seek and addresses are links, in the description and comments', async () => {
    const { p } = await comments({ comments: commentsPage([{ id: 'c0', text: 'At 1:02:03 see http://example.org/x_(y), thanks' }]) })
    await p.waitForSelector('.df-native-player video')
    const at = () => p.evaluate(() => document.querySelector('.df-native-player video').currentTime)
    await p.click('.df-comment-text button')
    assert.equal(await at(), 3723)
    await p.click('.df-watch-description summary')
    const links = p.locator('.df-watch-description-text .df-text-link')
    assert.deepEqual(await links.allTextContents(), ['0:00', '2:10', '9:45', '15:30', 'https://example.com/plans?a=1&b=2'])
    await links.nth(2).click()
    assert.equal(await at(), 585)
    assert.deepEqual(await p.locator('a.df-text-link').evaluateAll((els) => els.map((a) => [a.href, a.target, a.rel])), [
      ['https://example.com/plans?a=1&b=2', '_blank', 'noopener noreferrer'],
      ['http://example.org/x_(y)', '_blank', 'noopener noreferrer'],
    ])
    assert.match(await p.locator('.df-watch-description-text').textContent(), /plans\?a=1&b=2\)\. Not links: 16:9:1, 7:75, javascript:alert\(1\), <b>bold<\/b>$/)
  })

  test('watch page: more comments go below the rest, and the focus goes to them', async () => {
    const { p, text } = await comments({ comments: commentsPage(FIVE.slice(0, 3), { token: 'more' }), more: commentsPage(FIVE.slice(3)), create_comment: { ok: 1 } })
    await p.waitForSelector('text=More comments')
    await p.locator('text=More comments').press('Enter')
    await p.waitForSelector('text=Comment 4')
    assert.match(await focused(p), /Comment 3/)
    assert.equal(await p.locator('text=More comments').isVisible(), false)
    await p.fill('.df-comment-composer textarea', 'Mine')
    await p.click('.df-comment-composer button')
    await p.waitForSelector('text=Posted')
    assert.deepEqual(await text('.df-comments [role="status"]'), ['Comment posted'])
    assert.deepEqual(await text('.df-comment-text'), ['Mine', ...FIVE.map((c) => c.text)])
    assert.equal(await p.inputValue('.df-comment-composer textarea'), '')
  })

  test('watch page: comments that open by themselves leave the video in view (#92)', async () => {
    await h.setSettings({ ...V2, autoComments: true, autoDescription: true })
    const p = await h.youtube('/', { waitFor: null })
    await p.setViewportSize({ width: 1000, height: 480 })
    await p.goto('https://www.youtube.com/watch?v=vid00000000')
    await p.waitForSelector('.df-comments')
    const scrolled = () => p.evaluate(() => document.querySelector('.df-sheet').scrollTop)
    await p.waitForTimeout(800)
    assert.equal(await scrolled(), 0)
    await p.click('.df-comments-btn')
    await p.click('.df-comments-btn')
    await h.until(async () => (await scrolled()) > 0, { what: 'the button to scroll to the comments', timeout: 3000 })
  })

  test('watch page: the description opens automatically when asked', async () => {
    await h.setSettings({ ...V2, autoDescription: true })
    const p = await h.youtube('/watch?v=vid00000000', { waitFor: '.df-watch-title' })
    await h.until(async () => p.locator('.df-watch-description').evaluate((el) => el.open), { what: 'description open' })
  })

  test('wallpaper: a built-in preset floats the panels over it', async () => {
    await h.setSettings({ ...V2, wallpaper: { source: 'preset', presetId: 'aurora' }, surface: 'glass', surfaceOpacity: 0.6 })
    const p = await h.youtube('/')
    await p.waitForSelector('.df-backdrop .df-wall.df-ready')
    assert.equal(await rootAttr(p, 'wallpaper'), 'window')
    assert.equal(await rootAttr(p, 'surface'), 'glass')
    assert.match(await p.locator('.df-backdrop .df-wall').evaluate((el) => el.style.background), /radial-gradient/)
    assert.match(await p.locator('.df-sheet').evaluate((el) => getComputedStyle(el).backdropFilter), /blur/)
  })

  test('wallpaper: an animated GIF plays, and "Play animation" off swaps in its still poster', async () => {
    await h.putUpload(GIF_RECORD)
    await h.setSettings({ ...V2, wallpaper: GIF_REF })
    const p = await h.youtube('/')
    await p.waitForSelector('.df-backdrop .df-wall.df-upload.df-ready')
    const decoded = async () => p.locator('.df-backdrop .df-wall.df-ready').last().evaluate(async (el) => {
      const url = /url\("([^"]+)"\)/.exec(el.style.backgroundImage)?.[1] ?? ''
      const blob = await (await fetch(url)).blob()
      return { type: blob.type, bytes: [...new Uint8Array(await blob.arrayBuffer())].slice(13, 16) }
    })
    const live = await decoded()
    assert.equal(live.type, 'image/gif')
    assert.deepEqual(live.bytes, [255, 0, 0], 'the animated original is the one on screen')

    await h.patchSettings({ wallpaperAnimate: false })
    await h.until(async () => (await decoded()).bytes[2] === 255, { what: 'poster frame' })
  })

  test('wallpaper: a page cover, and switching it off without losing it', async () => {
    await h.setSettings({ ...V2, wallpaper: { source: 'preset', presetId: 'dusk' }, wallpaperPlacement: 'cover' })
    const p = await h.youtube('/')
    await p.waitForSelector('.df-cover .df-wall')
    assert.ok((await p.locator('.df-cover').evaluate((el) => el.getBoundingClientRect().height)) > 100)
    await h.patchSettings({ wallpaperEnabled: false })
    await h.until(async () => (await rootAttr(p, 'wallpaper')) === 'none')
    assert.equal((await h.getSettings()).wallpaper.presetId, 'dusk')
  })

  test('wallpaper: changing settings while a wallpaper loads never blanks it', async () => {
    // A poster big enough that decoding it takes a moment, as a real one does.
    const o = await h.options()
    const poster = await o.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 2400
      c.height = 1400
      const x = c.getContext('2d')
      const d = x.createImageData(c.width, c.height)
      for (let i = 0; i < d.data.length; i += 4) {
        d.data[i + 1] = (i * 7919) % 97
        d.data[i + 2] = 200
        d.data[i + 3] = 255
      }
      x.putImageData(d, 0, 0)
      return c.toDataURL('image/png')
    })
    await o.close()
    await h.putUpload({ ...GIF_RECORD, posterUrl: poster })
    await h.setSettings({ ...V2, wallpaper: GIF_REF })
    const p = await h.youtube('/')
    await p.waitForSelector('.df-backdrop .df-wall.df-upload.df-ready')
    // "Play animation" off, and the text size straight after - two writes back to back.
    await h.sw.evaluate(async (key) => {
      const { [key]: s } = await chrome.storage.local.get(key)
      await chrome.storage.local.set({ [key]: { ...s, wallpaperAnimate: false } })
      await chrome.storage.local.set({ [key]: { ...s, wallpaperAnimate: false, fontSize: 24 } })
    }, 'dumbify:settings')
    await h.until(async () => (await rootAttr(p, 'animate')) === 'off' &&
      (await p.evaluate(() => getComputedStyle(document.getElementById('dumbify-root')).getPropertyValue('--df-font-size').trim())) === '24px',
    { what: 'both settings applied' })
    // One wallpaper, ready - the poster - once the crossfade has settled.
    await h.until(async () => {
      const walls = await p.locator('.df-backdrop .df-wall').evaluateAll((els) => els.map((el) => el.classList.contains('df-ready')))
      return walls.length === 1 && walls[0]
    }, { what: 'the poster, alone and ready', timeout: 6000 })
  })

  test('wallpaper: a v1 image migrated while its tab is open stays on screen', async () => {
    await h.sw.evaluate(() => chrome.storage.local.clear())
    await h.setSettings({
      enabled: true, fontSize: 20, fontFamily: '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
      fontColor: '#1d1d1d', fontColorDark: '#f3f0e8', backgroundImage: GIF_RECORD.posterUrl, bgOpacity: 0.85, theme: 'light',
    })
    const p = await h.youtube('/')
    await p.waitForSelector('.df-backdrop .df-wall.df-ready')
    // Watch for any moment with no ready wallpaper at all.
    await p.evaluate(() => {
      window.blank = 0
      const check = () => { if (!document.querySelector('.df-backdrop .df-wall.df-ready')) window.blank++ }
      new MutationObserver(check).observe(document.querySelector('.df-backdrop'), { subtree: true, childList: true, attributes: true })
    })
    // Any settings change from the settings page migrates: the image moves into the
    // gallery, the settings are rewritten without it, and the page makes a thumbnail.
    const o = await h.options('#layout')
    await o.locator('.layout-cards .pick-card', { hasText: 'Cards' }).click()
    await h.until(async () => (await h.getSettings())?.version === 2, { what: 'migrated' })
    await h.until(async () => (await h.getUploads())[0]?.thumbUrl, { what: 'thumbnail' })
    await h.until(async () => /^#[0-9a-f]{6}$/.test((await h.getSettings()).wallpaper.average), { what: 'colours' })
    await h.until(async () => (await rootAttr(p, 'layout')) === 'cards', { what: 'tab updated' })
    await p.waitForTimeout(600)
    assert.equal(await p.evaluate(() => window.blank), 0, 'the wallpaper never went away')
    assert.equal(await p.locator('.df-backdrop .df-wall.df-ready').count(), 1)
  })

  test('wallpaper: a site that refuses blob: images still shows it', async () => {
    await h.putUpload(GIF_RECORD)
    // A blue average, so a wallpaper that failed to load would show as blue, not red.
    await h.setSettings({ ...V2, wallpaper: { ...GIF_REF, average: '#0000ff' }, wallpaperFade: 0 })
    const p = await h.context.newPage()
    const refused = []
    p.on('console', (m) => { if (/Refused to load/.test(m.text())) refused.push(m.text()) })
    await p.goto('https://www.youtube.com/?csp=strict')
    await p.waitForSelector('.df-backdrop .df-wall.df-ready')
    await p.waitForTimeout(600)
    // The frame around the panels, where the wallpaper shows: red, from the GIF itself.
    const png = await p.screenshot({ clip: { x: 2, y: 400, width: 4, height: 4 } })
    const pixel = await p.evaluate(async (b64) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob())
      const c = new OffscreenCanvas(1, 1).getContext('2d')
      c.drawImage(bmp, 0, 0)
      return [...c.getImageData(0, 0, 1, 1).data.slice(0, 3)]
    }, png.toString('base64'))
    assert.ok(pixel[0] > 200 && pixel[2] < 60, `wallpaper pixel ${pixel}`)
    assert.deepEqual(refused, [])
  })

  test('wallpaper: a video loop plays on a site that refuses blob: media', async () => {
    const o = await h.options()
    const video = await o.evaluate(async () => {
      const c = document.createElement('canvas')
      c.width = 320
      c.height = 180
      const x = c.getContext('2d')
      const rec = new MediaRecorder(c.captureStream(20), { mimeType: 'video/webm;codecs=vp8' })
      const chunks = []
      rec.ondataavailable = (e) => chunks.push(e.data)
      let n = 0
      const tick = setInterval(() => { x.fillStyle = `hsl(${(n++ * 30) % 360} 70% 50%)`; x.fillRect(0, 0, 320, 180) }, 50)
      rec.start(100)
      await new Promise((r) => setTimeout(r, 1000))
      const stopped = new Promise((r) => { rec.onstop = r })
      rec.stop()
      await stopped
      clearInterval(tick)
      const blob = new Blob(chunks, { type: 'video/webm' })
      return await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob) })
    })
    await o.close()
    await h.putUpload({ ...GIF_RECORD, id: 'up-e2e-video', kind: 'video', mime: 'video/webm', dataUrl: video, posterUrl: GIF_RECORD.posterUrl })
    await h.setSettings({ ...V2, wallpaper: { ...GIF_REF, uploadId: 'up-e2e-video', kind: 'video' } })
    const p = await h.youtube('/?csp=strict')
    await h.until(async () => p.locator('.df-backdrop video.df-wall.df-ready').evaluate((v) => !v.paused && v.readyState >= 2), { what: 'video playing' })
  })

  test('panels: a dark tint under a light theme keeps the text readable', async () => {
    await h.setSettings({
      ...V2, mode: 'light', lightTheme: 'paper', wallpaper: { source: 'preset', presetId: 'aurora' },
      surface: 'solid', surfaceTint: '#1e2a44',
    })
    const p = await h.youtube('/')
    await p.waitForSelector('#dumbify-root[data-tone="dark"] .df-item-row')
    const [title, sheet] = await p.evaluate(() => [
      getComputedStyle(document.querySelector('.df-item-title')).color,
      getComputedStyle(document.querySelector('.df-sheet')).backgroundColor,
    ])
    const lum = (rgb) => {
      const [r, g, b] = rgb.match(/[\d.]+/g).slice(0, 3).map((v) => {
        const c = Number(v) / 255
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const ratio = (lum(title) + 0.05) / (lum(sheet) + 0.05)
    assert.ok(ratio >= 7, `title ${title} on ${sheet} is ${ratio.toFixed(1)}:1`)
    // The top bar follows the panels rather than staying paper-cream over navy.
    const bar = await p.locator('.df-topbar').evaluate((el) => getComputedStyle(el).backgroundColor)
    assert.ok(lum(bar) < 0.1, `top bar ${bar}`)
  })

  test('panels: a pattern under clear panels keeps a dark theme dark', async () => {
    await h.setSettings({ ...V2, mode: 'dark', darkTheme: 'ink', wallpaper: { source: 'preset', presetId: 'dots' }, surface: 'clear' })
    const p = await h.youtube('/')
    await p.waitForSelector('#dumbify-root[data-surface="clear"] .df-backdrop .df-wall.df-ready')
    assert.equal(await rootAttr(p, 'tone'), 'dark')
    assert.equal(await rootVar(p, '--df-bg'), '#1d1d1d')
    // The dots sit on the theme's own page.
    const ground = await p.locator('.df-backdrop .df-wall').evaluate((el) => getComputedStyle(el).backgroundColor)
    assert.equal(ground, 'rgb(29, 29, 29)')
  })

  test('panels: clear panels give text a glow against the picture', async () => {
    await h.setSettings({ ...V2, wallpaper: { source: 'preset', presetId: 'aurora' }, surface: 'clear' })
    const p = await h.youtube('/')
    await p.waitForSelector('#dumbify-root[data-surface="clear"] .df-item-row')
    const shadow = await p.locator('.df-item-title').first().evaluate((el) => getComputedStyle(el).textShadow)
    assert.match(shadow, /rgba?\(/)
    assert.ok(shadow.split('rgba').length >= 3, `a layered glow: ${shadow}`)
    // An invisible underline would still cast that glow, as a dark bar under the name.
    const channel = p.locator('.df-item-channel-link').first()
    assert.equal(await channel.evaluate((el) => getComputedStyle(el).textDecorationLine), 'none')
    await channel.hover()
    await h.until(async () => (await channel.evaluate((el) => getComputedStyle(el).textDecorationLine)) === 'underline', { what: 'underline on hover' })
  })

  test('a v1 background image still shows before anything has migrated it', async () => {
    await h.sw.evaluate(() => chrome.storage.local.clear())
    await h.sw.evaluate((img) => chrome.storage.local.set({ 'dumbify:settings': {
      enabled: true, fontSize: 20, fontFamily: '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
      fontColor: '#1d1d1d', fontColorDark: '#f3f0e8', backgroundImage: img, bgOpacity: 0.85, theme: 'dark',
    } }), GIF_RECORD.dataUrl)
    const p = await h.youtube('/')
    await p.waitForSelector('.df-backdrop .df-wall.df-ready')
    assert.equal(await rootAttr(p, 'scheme'), 'dark')
  })
})

describe('reading view in another language', { skip }, () => {
  let h
  before(async () => { h = await launch({ locale: 'de-DE' }) })
  after(async () => { await h?.close() })

  test('dates and counts are written in English, like every other word', async () => {
    await h.setSettings(V2)
    const p = await h.youtube('/')
    const sub = await p.locator('.df-page-sub').first().textContent()
    assert.match(sub, /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2} · /)
    const w = await h.youtube('/watch?v=vid00000000', { waitFor: '.df-watch-title' })
    const meta = await w.locator('.df-watch-meta-bar').textContent()
    assert.doesNotMatch(meta, /Aufrufe|Jan\.|Okt\.|Dez\./)
  })
})


describe('reduced motion', { skip }, () => {
  let h
  before(async () => { h = await launch({ reducedMotion: 'reduce' }) })
  after(async () => { await h?.close() })

  test('nothing moves: live wallpapers hold still, a GIF shows its poster, settings tiles stop', async () => {
    await h.setSettings({ ...V2, wallpaper: { source: 'preset', presetId: 'aurora-live' } })
    const p = await h.youtube('/')
    await p.waitForSelector('.df-backdrop .df-wall.df-live.df-ready')
    assert.equal(await p.locator('.df-backdrop .df-wall').evaluate((el) => getComputedStyle(el).animationName), 'none')

    await h.putUpload(GIF_RECORD)
    await h.setSettings({ ...V2, wallpaper: GIF_REF })
    // The still poster is blue where the animation's first frame is red.
    await h.until(async () => {
      const bytes = await p.locator('.df-backdrop .df-wall.df-ready').last().evaluate(async (el) => {
        const url = /url\("([^"]+)"\)/.exec(el.style.backgroundImage)?.[1] ?? ''
        return [...new Uint8Array(await (await (await fetch(url)).blob()).arrayBuffer())].slice(13, 16)
      })
      return bytes[2] === 255
    }, { what: 'the poster' })

    const o = await h.options('#wallpaper')
    const tile = o.locator('.preset-art.is-live').first()
    assert.equal(await tile.evaluate((el) => getComputedStyle(el).animationName), 'none')
  })
})

test('watch page: fullscreen is the video, not the page around it', { skip }, async (t) => {
  // A browser of its own: headless Chromium grants no fullscreen once its first window
  // has been closed, which is how the tests above start.
  const h = await launch()
  t.after(() => h.close())
  // The fixture's player never reports ready, so it is moved in late - which once left
  // the fullscreen controls unhandled (#70).
  const p = await h.youtube('/watch?v=vid00000000', { waitFor: '.df-native-player' })
  await p.evaluate(() => {
    const player = document.getElementById('movie_player')
    player.insertAdjacentHTML('beforeend', '<div class="ytp-chrome-bottom"><button class="ytp-fullscreen-button" style="position:absolute;bottom:0;right:0">F</button></div>')
    // What YouTube's own player does: the whole document.
    const native = () => document.documentElement.requestFullscreen()
    player.addEventListener('dblclick', native)
    player.querySelector('button').addEventListener('click', native)
  })
  const full = () => p.evaluate(() => document.fullscreenElement?.id ?? null)
  for (const [how, act] of [
    ['button', () => p.click('.ytp-fullscreen-button')],
    ['f', () => p.keyboard.press('f')],
    ['double-click', () => p.dblclick('#movie_player', { position: { x: 200, y: 150 } })],
  ]) {
    await act()
    await h.until(async () => (await full()) !== null, { what: `fullscreen by ${how}` })
    assert.equal(await full(), 'movie_player', how)
    await p.evaluate(() => document.exitFullscreen())
    await h.until(async () => (await full()) === null, { what: 'leaving fullscreen' })
  }
})

describe('watch page: player, playlist and Save menu', { skip }, () => {
  let h
  before(async () => { h = await launch({ viewport: { width: 1366, height: 657 } }) })
  after(async () => { await h?.close() })
  beforeEach(async () => {
    for (const p of h.context.pages()) await p.close()
    await h.setSettings(V2)
  })

  // Opens a watch page made by the fixture, with `api(endpoint, body)` answering InnerTube:
  // an object is the reply, anything falsy a failed request.
  async function watch(options = {}, { list = '', video = sampleVideos()[0], api = () => null } = {}) {
    const p = await h.context.newPage()
    await p.route('**/watch?**', (r) => r.fulfill({ contentType: 'text/html', body: watchPage(video, options) }))
    await p.route('**/youtubei/**', (r) => {
      const reply = api(new URL(r.request().url()).pathname.replace('/youtubei/v1/', ''), r.request().postDataJSON())
      return reply ? r.fulfill({ json: reply }) : r.fulfill({ status: 500, body: '' })
    })
    await p.goto(`https://www.youtube.com/watch?v=${video.id}${list && `&list=${list}`}`)
    await p.waitForSelector('.df-watch-layout, .df-404')
    return p
  }

  test('a mix lists its videos, from the watch page itself', async () => {
    const videos = sampleVideos(25)
    const p = await watch({ panel: playlistPanel({ videos, title: 'Mix - Joinery', endless: true }) }, { list: 'RDvid00000000' })
    await h.until(async () => (await p.locator('.df-playlist-item').count()) === 25, { what: 'the mix', timeout: 3000 })
    assert.match(await p.locator('.df-playlist-header').textContent(), /^Mix - Joinery1 \/ 25$/)
    assert.equal(await p.locator('.df-playlist-item-title').nth(3).textContent(), videos[3].title)
  })

  test('far into a long playlist the panel keeps your place, and loads on from there', async () => {
    const videos = sampleVideos(200)
    let up = false
    const p = await watch({ panel: playlistPanel({ videos: videos.slice(130, 180), before: 130, current: 20, total: 446, token: 'panel-two' }) }, {
      list: 'PLe2e', video: videos[150],
      api: (endpoint, body) => up && endpoint === 'next' && body.continuation === 'panel-two' && {
        continuationContents: { playlistPanelContinuation: playlistPanel({ videos: videos.slice(180), before: 180, current: -1 }) },
      },
    })
    await p.locator('.df-playlist-item--current').waitFor({ timeout: 3000 })
    assert.equal(await p.locator('.df-group-count').textContent(), '151 / 446')
    assert.equal(await p.locator('.df-playlist-item-num').first().textContent(), '131')
    const more = p.locator('.df-playlist-load-more')
    await more.click()
    await p.getByRole('button', { name: 'Couldn’t load more. Try again' }).waitFor({ timeout: 5000 })
    up = true
    const scrolled = () => p.locator('.df-playlist-panel').evaluate((el) => el.scrollTop)
    const before = await scrolled()
    assert.ok(before > 0)
    await more.focus()
    await p.keyboard.press('Enter')
    await h.until(async () => (await p.locator('.df-playlist-item').count()) === 70, { what: 'the next videos' })
    await p.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    assert.ok(await scrolled() >= before, 'stays at the new videos')
    assert.match(await p.evaluate(() => document.activeElement.textContent), /^181/)
    assert.equal(await p.locator('.df-playlist-item-num').last().textContent(), '200')
    assert.equal(await more.count(), 0)
  })

  test('the playlist panel opens at the current video in every layout', async () => {
    const videos = sampleVideos(40)
    for (const watchLayout of ['classic', 'theater', 'split']) {
      await h.setSettings({ ...V2, watchLayout })
      const p = await watch({ panel: playlistPanel({ videos, current: 5 }) }, { list: 'PLe2e', video: videos[5] })
      const inside = () => p.evaluate(() => {
        const item = document.querySelector('.df-playlist-item--current')?.getBoundingClientRect()
        const panel = document.querySelector('.df-playlist-panel').getBoundingClientRect()
        return !!item && item.top >= panel.top && item.bottom <= panel.bottom
      })
      await h.until(inside, { what: `the current video in view in ${watchLayout}`, timeout: 3000 })
    }
  })

  test('Next and Previous sit in the playlist heading', async () => {
    const videos = sampleVideos(3)
    const steps = async (current) => {
      const p = await watch({ panel: playlistPanel({ videos, current }) }, { list: 'PLe2e', video: videos[current] })
      await p.locator('.df-playlist-item--current').waitFor()
      return Promise.all(['Previous video', 'Next video'].map(async (name) => {
        const link = p.locator('.df-playlist-header').getByRole('link', { name })
        return (await link.count()) ? link.getAttribute('href') : null
      }))
    }
    const to = (i) => `/watch?v=${videos[i].id}&list=PLe2e`
    assert.deepEqual(await steps(0), [null, to(1)])
    assert.deepEqual(await steps(1), [to(0), to(2)])
    assert.deepEqual(await steps(2), [to(1), null])
  })

  const SAVE_OPTIONS = { contents: ['Watch later', 'Woodwork', 'Trams'].map((title, i) => ({
    playlistAddToOptionRenderer: { playlistId: `PL${i}`, title: { simpleText: title }, containsSelectedVideos: i ? 'NONE' : 'ALL' },
  })) }
  const saveApi = (endpoint) => endpoint === 'playlist/get_add_to_playlist' && SAVE_OPTIONS
  const saveButton = (p) => p.locator('.df-watch-actions > button', { hasText: 'Save' })

  test('the Save menu is in view when it opens on a laptop-sized screen', async () => {
    const p = await watch({}, { api: saveApi })
    // Until the player is in, the button sits higher up the page.
    await p.waitForSelector('.df-native-player')
    await h.until(() => saveButton(p).evaluate((el) => el.getBoundingClientRect().bottom > innerHeight - 130), { what: 'the button near the bottom edge' })
    await saveButton(p).click()
    await p.locator('.df-save-create-open').waitFor()
    const inView = (sel) => p.locator(sel).evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight)
    assert.ok(await inView('.df-save-picker'))
    await p.locator('.df-save-create-open').click()
    assert.ok(await inView('.df-save-create-submit'))
  })

  test('Escape in the Save menu hands focus back to the Save button', async () => {
    const p = await watch({}, { api: saveApi })
    await saveButton(p).click()
    await p.locator('.df-save-row').first().focus()
    await p.keyboard.press('Escape')
    assert.equal(await p.locator('.df-save-picker').count(), 0)
    assert.ok(await saveButton(p).evaluate((el) => el === document.activeElement))
  })

  test('a Save menu that fails to load says so, and tries again', async () => {
    let up = false
    const p = await watch({}, { api: (endpoint) => up && saveApi(endpoint) })
    await saveButton(p).click()
    await p.locator('.df-save-picker-status', { hasText: 'Couldn’t load your playlists.' }).waitFor({ timeout: 5000 })
    up = true
    await p.locator('.df-save-picker').getByRole('button', { name: 'Try again' }).click()
    await p.locator('.df-save-row', { hasText: 'Woodwork' }).waitFor()
    assert.ok(await p.locator('.df-save-row').first().evaluate((el) => el === document.activeElement))
  })

  test('the Save menu does not guess what is saved when YouTube fails to say', async () => {
    const p = await watch()
    const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { gridRenderer: { items: [
      { gridPlaylistRenderer: { playlistId: 'PL1', title: { simpleText: 'Woodwork' } } }] } } } }] } } }
    await p.route('**/feed/playlists?df=*', (r) => r.fulfill({ contentType: 'text/html', body: `<script>var ytInitialData = ${JSON.stringify(data)};</script>` }))
    await saveButton(p).click()
    await p.locator('.df-save-picker', { hasText: /Woodwork|Couldn/ }).waitFor({ timeout: 5000 })
    assert.equal(await p.locator('.df-save-row', { hasText: 'Woodwork' }).count(), 0)
  })

  test('Minimal leaves out comments and the like button, even in Split', async () => {
    await h.setSettings({ ...V2, level: 'minimal', watchLayout: 'split', autoComments: true })
    let asked = 0
    const p = await watch({}, { api: (endpoint) => { if (endpoint === 'next') asked++ } })
    await saveButton(p).waitFor()
    await h.until(() => p.evaluate(() => document.getElementById('dumbify-root').dataset.level === 'minimal'), { what: 'the settings' })
    assert.equal(await p.locator('.df-like-btn, .df-comments-btn, .df-comments').filter({ visible: true }).count(), 0)
    await h.setSettings({ ...V2, level: 'calm', watchLayout: 'split' })
    await p.locator('.df-comments').waitFor()
    assert.ok(await p.locator('.df-like-btn').isVisible())
    assert.ok(asked <= 1, 'comments are only asked for once they show')
  })

  test('ticking or making a playlist keeps the keyboard in the Save menu', async () => {
    const p = await watch({}, { api: (endpoint) => saveApi(endpoint)
      || (endpoint === 'browse/edit_playlist' && { status: 'STATUS_SUCCEEDED' }) || (endpoint === 'playlist/create' && { playlistId: 'PLnew' }) })
    await saveButton(p).click()
    await p.route('**/browse/edit_playlist**', async (r) => { await p.waitForTimeout(100); await r.fallback() })
    const focused = () => p.evaluate(() => document.activeElement.closest('.df-save-row')?.textContent ?? 'nothing')
    const row = p.locator('.df-save-row', { hasText: 'Woodwork' })
    await row.focus()
    await p.keyboard.press('Enter')
    await h.until(async () => (await row.getAttribute('aria-checked')) === 'true' && await row.isEnabled(), { what: 'the tick' })
    assert.match(await focused(), /Woodwork/)
    await p.locator('.df-save-create-open').click()
    await p.keyboard.type('Boats')
    await p.keyboard.press('Enter')
    await p.locator('.df-save-row', { hasText: 'Boats' }).waitFor()
    assert.match(await focused(), /Boats/)
  })

  test('the Save button keeps its label, and a failed save is said in words', async () => {
    const p = await watch({}, { api: saveApi })
    await saveButton(p).click()
    const row = p.locator('.df-save-row', { hasText: 'Woodwork' })
    await row.click()
    await p.locator('.df-toast', { hasText: 'Couldn’t save to Woodwork' }).waitFor({ timeout: 5000 })
    assert.equal(await row.getAttribute('aria-checked'), 'false')
    assert.equal(await saveButton(p).textContent(), 'Save to…')
  })

  test('a player that takes more than 10 seconds still appears', async () => {
    const p = await watch({ player: false })
    await p.getByText('Still loading this video.').waitFor({ timeout: 14000 })
    assert.ok(await p.getByRole('button', { name: 'Try again' }).isVisible())
    await p.evaluate(() => document.querySelector('ytd-app')
      .insertAdjacentHTML('beforeend', '<div id="movie_player" class="html5-video-player"><video></video></div>'))
    await p.waitForSelector('.df-player-screen > .df-native-player')
    assert.equal(await p.getByText('Still loading this video.').count(), 0)
  })

  test('a video YouTube will not play says why, and keeps its details and playlist', async () => {
    const videos = sampleVideos(5)
    const reason = 'Join this channel to get access to members-only content'
    const p = await watch({ playability: { status: 'UNPLAYABLE', reason: { simpleText: reason } }, panel: playlistPanel({ videos, current: 1 }) },
      { list: 'PLe2e', video: videos[1] })
    assert.equal(await p.locator('.df-empty-title').textContent(), 'This video can’t be played here')
    assert.ok(await p.getByText(reason).isVisible())
    assert.equal(await p.locator('.df-watch-title').textContent(), videos[1].title)
    assert.equal(await p.locator('.df-watch-channel-name').textContent(), videos[1].channel)
    assert.equal(await p.locator('.df-playlist-panel').count(), 1)
    assert.equal(await p.locator('.df-404, .df-native-player').count(), 0)
  })

  test('a private or removed video in a playlist still leaves a way on', async () => {
    const videos = sampleVideos(3)
    const p = await watch({ playability: { status: 'LOGIN_REQUIRED', reason: { simpleText: 'Private video' } }, details: false, panel: playlistPanel({ videos, current: 1 }) },
      { list: 'PLe2e', video: videos[1] })
    assert.ok(await p.getByText('Private video').isVisible())
    assert.equal(await p.locator('a.df-playlist-item[href]').count(), 2)
    assert.equal(await p.locator('.df-watch-info, .df-comments').count(), 0)
  })

  test('a finished video stays put, unless a playlist has another one', async () => {
    const videos = sampleVideos(3)
    // What YouTube's player sets off when its countdown runs out; the app then loads the video.
    const moves = async (options, where, ask, typeIn) => {
      const p = await watch(options, where)
      await p.waitForSelector('.df-native-player')
      await p.evaluate((asked) => {
        window.moved = false
        const app = document.querySelector('ytd-app')
        app.addEventListener('yt-navigate', () => { window.moved = true })
        const go = () => app.dispatchEvent(new CustomEvent('yt-navigate', { bubbles: true }))
        if (asked) document.addEventListener('keydown', go)
        else go()
      }, !!ask)
      if (typeIn) await p.focus(typeIn)
      if (ask) await p.keyboard.press('Shift+N')
      return p.evaluate(() => window.moved)
    }
    const inList = (current) => [{ panel: playlistPanel({ videos, current }) }, { list: 'PLe2e', video: videos[current] }]
    const [alone, asked, typing, next, last, unreadable] = await Promise.all([
      moves(), moves({}, {}, true), moves({}, {}, true, '.df-search-input'), moves(...inList(0)), moves(...inList(2)), moves({}, { list: 'RDe2e' }),
    ])
    assert.deepEqual({ alone, asked, typing, next, last, unreadable },
      { alone: false, asked: true, typing: false, next: true, last: false, unreadable: false })
  })

  test('nothing is laid over the end of a video', async () => {
    const p = await watch()
    await p.waitForSelector('.df-native-player')
    const shown = await p.evaluate(() => {
      const player = document.getElementById('movie_player')
      // The player itself carries state classes with the same words in them.
      player.classList.add('ytp-autonav-endscreen-cancelled-state', 'ytp-fullscreen-grid-active')
      return ['ytp-ce-element ytp-ce-video', 'html5-endscreen videowall-endscreen', 'ytp-autonav-endscreen-countdown-overlay',
        'ytp-fullscreen-grid', 'ytp-modern-videowall-still', 'ytp-upnext', 'ytp-chrome-bottom'].filter((name) => {
        player.insertAdjacentHTML('beforeend', `<div class="${name}" style="display:block">x</div>`)
        return player.lastElementChild.getClientRects().length > 0
      })
    })
    assert.deepEqual(shown, ['ytp-chrome-bottom'])
  })
})

describe('the YouTube app behind the page', { skip }, () => {
  let h
  let loads
  before(async () => { h = await launch() })
  after(() => h?.close())
  beforeEach(async () => {
    loads = 0
    await h.context.unrouteAll()
    await h.context.clearCookies()
  })

  // The page as the fixtures have it, plus an app script and stylesheet like YouTube's.
  async function open(path, { cookie = true, edit = (body) => body } = {}) {
    if (cookie) await h.context.addCookies([{ name: 'SAPISID', value: 'x', domain: '.youtube.com', path: '/', secure: true }])
    await h.context.route(/^https:/, (route) => {
      const url = route.request().url()
      if (/app\.(js|css)/.test(url)) {
        return route.fulfill({ contentType: url.endsWith('css') ? 'text/css' : 'text/javascript', body: url.endsWith('css') ? '' : 'window.ytApp = 1' })
      }
      if (route.request().isNavigationRequest()) loads++
      const f = fixtureFor(url)
      return route.fulfill({ status: f.status, contentType: f.contentType, body: edit(f.body).replace('<ytd-app>', '<link rel="stylesheet" href="/app.css"><script src="/app.js"></script><ytd-app>') })
    })
    const p = await h.context.newPage()
    await p.goto(`https://www.youtube.com${path}`)
    return p
  }
  const app = (p) => p.evaluate(() => window.ytApp === 1)

  test('stays out of pages that only need their data, and the page still loads', async () => {
    for (const path of ['/', '/results?search_query=joinery', '/feed/subscriptions', '/feed/history']) {
      const p = await open(path)
      await p.waitForSelector('#df-feed a.df-item-row')
      assert.equal(await app(p), false, path)
      assert.equal(await p.evaluate(() => window.ytcfg.data_.INNERTUBE_API_KEY), 'e2e-test-key', 'the inline config still runs')
      await p.waitForFunction(() => document.readyState === 'complete')
      await p.close()
    }
  })

  test('runs where Dumbify needs it, and for a reader who is signed out', async () => {
    for (const [path, options] of [['/watch?v=vid00000000'], ['/@WorkshopNotes'], ['/', { cookie: false }]]) {
      await h.context.clearCookies()
      const p = await open(path, options)
      await p.waitForSelector('#dumbify-root .df-nav-link')
      assert.equal(await app(p), true, path)
      await p.close()
    }
  })

  test('comes back with one reload when the session has ended', async () => {
    const p = await open('/', { edit: (body) => body.replace('"LOGGED_IN":true', '"LOGGED_IN":false') })
    await p.waitForSelector('.df-signin')
    assert.equal(await app(p), true)
    assert.equal(loads, 2)
  })

  test('comes back when Dumbify fails', async () => {
    const p = await open('/', { edit: (body) => body.replace('var ytInitialData = {', 'var ytInitialData = {"alerts":5,') })
    await p.waitForFunction(() => window.ytApp === 1 && document.documentElement.classList.contains('df-failed'))
    assert.equal(await p.evaluate(() => getComputedStyle(document.body).visibility), 'visible')
  })

  test('links carry prefetch rules the browser accepts', async () => {
    const p = await open('/')
    const cdp = await h.context.newCDPSession(p)
    const rules = new Promise((resolve) => cdp.on('Preload.ruleSetUpdated', (e) => resolve(e.ruleSet)))
    await cdp.send('Preload.enable')
    const { errorType, sourceText } = await rules
    assert.equal(errorType, undefined)
    assert.equal(JSON.parse(sourceText).prefetch.length, 2)
  })

  test('a link in a comment can’t reach another site, or sign you out, before a click', async () => {
    const p = await open('/')
    await p.waitForSelector('#df-feed a.df-item-row')
    const cdp = await h.context.newCDPSession(p)
    let urls = []
    cdp.on('Preload.preloadingAttemptSourcesUpdated', (e) => { urls = e.preloadingAttemptSources.map((s) => s.key.url) })
    await cdp.send('Preload.enable')
    await p.evaluate(() => document.getElementById('dumbify-content').insertAdjacentHTML('beforeend',
      '<a href="https://example.com/">outside</a><a href="/logout">signs you out</a><a href="/results?search_query=trams">inside</a>'))
    await h.until(() => urls.some((u) => u.endsWith('/results?search_query=trams')), { what: 'the new links' })
    assert.ok(urls.some((u) => u.includes('/watch?v=')))
    assert.deepEqual(urls.filter((u) => /example|logout/.test(u)), [])
  })
})
