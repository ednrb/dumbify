import {
  LEGACY_UPLOAD_ID, NO_WALLPAPER, applySettingsPatch,
  legacyBackground, normalizeSettings, type DumbifySettings, type WallpaperRef,
} from './settings.ts'
import {
  dataUrlBytes, isWallpaperRecord, mimeOfDataUrl, normalizeUploads, pruneUploads, refFromUpload,
  summarize, withUpload, type StillInfo, type UploadSummary, type WallpaperRecord,
} from './wallpaper.ts'

export const SETTINGS_KEY = 'dumbify:settings'
// Uploaded wallpapers live apart from the settings: each one's bytes under its own key,
// and one small list describing them all. v1 kept its image inside the settings object,
// so every font-size tweak re-read and re-wrote megabytes of base64, and every storage
// change event shipped all of it to every open YouTube tab and the service worker. Now a
// settings write is a few hundred bytes, and an image only moves when it changes.
export const UPLOADS_KEY = 'dumbify:uploads'
export const UPLOAD_PREFIX = 'dumbify:upload:'

export function uploadKey(id: string): string {
  return UPLOAD_PREFIX + id
}

// chrome.storage vanishes when the extension context is invalidated - the tab keeps
// running the already-injected content script after the extension reloads or Chrome
// auto-updates it. Every call below reached straight through chrome.storage.local, so
// the first one threw inside a Promise executor, which turns a synchronous throw into a
// rejected promise: "Uncaught (in promise) TypeError: Cannot read properties of
// undefined (reading 'local')", with no catch anywhere in the chain.
function storageArea(): chrome.storage.StorageArea | null {
  return globalThis.chrome?.storage?.local ?? null
}

const NO_CONTEXT = 'Dumbify lost its connection to the extension. Reload the page.'

// A save that did not happen must say so, with a message worth showing.
async function withStorage<T>(work: (area: chrome.storage.StorageArea) => Promise<T>): Promise<T> {
  const area = storageArea()
  if (!area) throw new Error(NO_CONTEXT)
  try {
    return await work(area)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not reach extension storage'
    throw new Error(/context invalidated/i.test(message) ? NO_CONTEXT
      : /quota/i.test(message) ? 'There isn’t room to store that. Try a smaller file.'
      : message)
  }
}

const set = (key: string, value: unknown) => withStorage((area) => area.set({ [key]: value }))
const remove = (key: string) => withStorage((area) => area.remove(key))

// For a read whose result is written back: failing here has to stop the write, or
// "nothing stored" would be saved over what is.
const read = (key: string): Promise<unknown> => withStorage(async (area) => (await area.get(key))[key] ?? null)

// Reads for display degrade to "nothing stored", so callers fall back to the defaults and
// the reading view still renders rather than dying on a rejected promise.
const get = (key: string): Promise<unknown> => read(key).catch(() => null)

// setSettings is a read-modify-write. Two in flight at once - a double-click in the
// popup, a slider and a toggle - both read the same old object and the second write
// silently dropped the first change. Queueing them per context makes each one read the
// result of the last.
let queue: Promise<unknown> = Promise.resolve()

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work)
  queue = run.catch(() => undefined)
  return run
}

export async function getUploads(): Promise<UploadSummary[]> {
  return normalizeUploads(await get(UPLOADS_KEY))
}

const uploadsToChange = async () => normalizeUploads(await read(UPLOADS_KEY))

/**
 * Files an upload in the gallery: the bytes first, then the list that names them, so
 * nothing ever lists bytes that are not there. Makes room by dropping the oldest uploads
 * not in `keep`, and returns them.
 */
async function storeUpload(record: WallpaperRecord, info: Partial<StillInfo> | null, keep: string[] = []): Promise<UploadSummary[]> {
  const before = await uploadsToChange()
  await set(uploadKey(record.id), record)
  const { kept, removed } = pruneUploads(withUpload(before, summarize(record, info)), new Set([record.id, ...keep]))
  try {
    await set(UPLOADS_KEY, kept)
  } catch (err) {
    // Bytes no list names could never be seen or deleted again - unless the old list
    // already names them.
    if (!before.some((u) => u.id === record.id)) await remove(uploadKey(record.id)).catch(() => {})
    throw err
  }
  for (const u of removed) await remove(uploadKey(u.id)).catch(() => {})
  return removed
}

function legacyRecord(bg: string): WallpaperRecord {
  return {
    id: LEGACY_UPLOAD_ID, name: 'Background image', mime: mimeOfDataUrl(bg) || 'image/jpeg',
    kind: 'image', dataUrl: bg, posterUrl: '', width: 0, height: 0,
    bytes: dataUrlBytes(bg),
  }
}

/** v1 kept the background image inside the settings object; file it in the gallery. */
async function migrateLegacyWallpaper(raw: unknown): Promise<void> {
  const bg = legacyBackground(raw)
  if (!bg) return
  if (isWallpaperRecord(await read(uploadKey(LEGACY_UPLOAD_ID)))) return
  await storeUpload(legacyRecord(bg), null)
}

/** The settings, for a write that will replace them: a v1 image is filed first, or it would be lost. */
async function settingsToChange(): Promise<DumbifySettings> {
  const raw = await read(SETTINGS_KEY)
  await migrateLegacyWallpaper(raw)
  return normalizeSettings(raw)
}

function inUse(s: DumbifySettings): string[] {
  return s.wallpaper.source === 'upload' ? [s.wallpaper.uploadId] : []
}

export async function getSettings(): Promise<DumbifySettings> {
  return normalizeSettings(await get(SETTINGS_KEY))
}

/** Applies a partial update and resolves with the settings as stored. */
export function setSettings(partial: Partial<DumbifySettings>): Promise<DumbifySettings> {
  return enqueue(async () => {
    const next = applySettingsPatch(await settingsToChange(), partial)
    await set(SETTINGS_KEY, next)
    return next
  })
}

/** Moves v1 data into place. Safe to call repeatedly; the service worker calls it on update. */
export function migrateStorage(): Promise<void> {
  return enqueue(async () => {
    const raw = await read(SETTINGS_KEY)
    if (raw === null || (raw as { version?: unknown }).version !== undefined) return
    await migrateLegacyWallpaper(raw)
    await set(SETTINGS_KEY, normalizeSettings(raw))
  })
}

/**
 * Back to defaults - except the on/off switch, which is not a look. Uploads stay in the
 * gallery: they are the reader's files, and deleting them is a separate, explicit act.
 */
export function resetSettings(): Promise<DumbifySettings> {
  return enqueue(async () => {
    const { enabled } = await settingsToChange()
    const next = normalizeSettings({ enabled })
    await set(SETTINGS_KEY, next)
    return next
  })
}

/**
 * Replaces the settings with an imported backup, adding its wallpaper to the gallery.
 * Like a reset, it leaves the on/off switch as it is: a backup made while Dumbify was
 * switched off should not switch it off here.
 */
export function replaceSettings(settings: DumbifySettings, wallpaper: WallpaperRecord | null): Promise<DumbifySettings> {
  return enqueue(async () => {
    const current = await settingsToChange()
    const next = { ...settings, enabled: current.enabled }
    if (wallpaper) {
      await storeUpload(wallpaper, { average: next.wallpaper.average, vibrant: next.wallpaper.vibrant }, inUse(current))
    }
    await set(SETTINGS_KEY, next)
    return next
  })
}

/**
 * The stored upload the settings point at, or null. Before the service worker has run
 * the migration, a v1 image is still inline in the settings object - read it from there.
 */
export async function getWallpaper(ref: WallpaperRef): Promise<WallpaperRecord | null> {
  if (ref.source !== 'upload' || !ref.uploadId) return null
  const record = await get(uploadKey(ref.uploadId))
  if (isWallpaperRecord(record) && record.id === ref.uploadId) return record
  if (ref.uploadId === LEGACY_UPLOAD_ID) {
    const bg = legacyBackground(await get(SETTINGS_KEY))
    if (bg) return legacyRecord(bg)
  }
  return null
}

/**
 * Adds an upload to the gallery - and, given `use`, makes it the wallpaper with those
 * settings alongside, after the bytes are safely stored: a reader who sees the new
 * settings must be able to find what they name.
 */
export function addUpload(
  record: WallpaperRecord,
  info: Partial<StillInfo> | null,
  use?: Partial<DumbifySettings>,
): Promise<{ settings: DumbifySettings; removed: UploadSummary[] }> {
  return enqueue(async () => {
    let settings = await settingsToChange()
    const removed = await storeUpload(record, info, use ? [] : inUse(settings))
    if (use) {
      settings = applySettingsPatch(settings, { ...use, wallpaper: refFromUpload(summarize(record, info)) })
      await set(SETTINGS_KEY, settings)
    }
    return { settings, removed }
  })
}

/** Deletes an upload from the gallery. If it was the wallpaper, now there is none. */
export function deleteUpload(id: string): Promise<DumbifySettings> {
  return enqueue(async () => {
    // Written back even when unchanged: a v1 object still holding its image inline would
    // otherwise bring a deleted "Background image" straight back.
    let settings = normalizeSettings(await read(SETTINGS_KEY))
    const uploads = await uploadsToChange()
    if (settings.wallpaper.source === 'upload' && settings.wallpaper.uploadId === id) {
      settings = applySettingsPatch(settings, { wallpaper: { ...NO_WALLPAPER } })
    }
    await set(SETTINGS_KEY, settings)
    await set(UPLOADS_KEY, uploads.filter((u) => u.id !== id))
    await remove(uploadKey(id))
    return settings
  })
}

/**
 * Fills in the thumbnails and colours uploads are missing: an image carried over from
 * v1, or one restored from a backup. `analyze` does the pixel work, which needs a
 * context with OffscreenCanvas.
 */
export async function completeUploads(analyze: (record: WallpaperRecord) => Promise<StillInfo | null>): Promise<void> {
  for (const pending of (await getUploads()).filter((u) => !u.thumbUrl)) {
    const record = await getWallpaper(refFromUpload(pending))
    const info = record ? await analyze(record) : null
    if (!info) continue
    await enqueue(async () => {
      const list = await uploadsToChange()
      const i = list.findIndex((u) => u.id === pending.id)
      if (i === -1) return // deleted meanwhile
      const u = list[i]
      const filled: UploadSummary = {
        ...u,
        thumbUrl: info.thumbUrl,
        average: u.average || info.average,
        vibrant: u.vibrant || info.vibrant,
        width: u.width || info.width,
        height: u.height || info.height,
      }
      list[i] = filled
      await set(UPLOADS_KEY, list)
      // The settings carry the colours too: the first paint and "accent from wallpaper"
      // read them there.
      const s = normalizeSettings(await read(SETTINGS_KEY))
      const ref = s.wallpaper
      if (ref.source === 'upload' && ref.uploadId === u.id && (!ref.average || !ref.vibrant)) {
        await set(SETTINGS_KEY, applySettingsPatch(s, {
          wallpaper: {
            ...ref,
            average: ref.average || filled.average,
            vibrant: ref.vibrant || filled.vibrant,
          },
        }))
      }
    })
  }
}

type Changes = Record<string, chrome.storage.StorageChange>

function onLocalChange(cb: (changes: Changes) => void) {
  storageArea()?.onChanged.addListener(cb)
}

export function onSettingsChange(cb: (s: DumbifySettings) => void) {
  onLocalChange((changes) => {
    // Normalised like every read: the new value may be a v1 object written by a tab
    // still running the old build, or missing keys entirely.
    if (changes[SETTINGS_KEY]) cb(normalizeSettings(changes[SETTINGS_KEY].newValue))
  })
}

export function onUploadsChange(cb: (uploads: UploadSummary[]) => void) {
  onLocalChange((changes) => {
    if (changes[UPLOADS_KEY]) cb(normalizeUploads(changes[UPLOADS_KEY].newValue))
  })
}

/** An upload's bytes were stored, stored again, or deleted. */
export function onUploadChange(cb: (id: string) => void) {
  onLocalChange((changes) => {
    for (const key of Object.keys(changes)) {
      if (key.startsWith(UPLOAD_PREFIX)) cb(key.slice(UPLOAD_PREFIX.length))
    }
  })
}
