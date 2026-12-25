// Thumbnails and colours for an uploaded wallpaper, made from its bytes with no DOM: the
// service worker makes them for an image carried over from v1, and any extension page
// can make them for an upload that arrived without them (a restored backup).

import { paletteFromPixels } from './color.ts'
import { blobToDataUrl, dataUrlToBlob, tooSmall, type StillInfo, type WallpaperRecord } from './wallpaper.ts'

/** Twice the size a gallery tile shows it at. */
export const THUMB_WIDTH = 240
export const THUMB_HEIGHT = 150

/**
 * A thumbnail cropped the way the wallpaper fills a window, the image's colours and its
 * size - or null where this context cannot decode it.
 */
export async function analyzeStill(dataUrl: string): Promise<StillInfo | null> {
  const blob = dataUrlToBlob(dataUrl)
  if (!blob) return null
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(blob)
  } catch {
    return null
  }
  try {
    const { width, height } = bitmap
    const thumb = new OffscreenCanvas(THUMB_WIDTH, THUMB_HEIGHT)
    const ctx = thumb.getContext('2d')
    if (!ctx) return null
    ctx.imageSmoothingQuality = 'high'
    if (tooSmall(width, height)) {
      // Too small to fill a window, so it tiles - and the thumbnail shows it tiled.
      const pattern = ctx.createPattern(bitmap, 'repeat')
      if (pattern) {
        pattern.setTransform(new DOMMatrix().scale(0.5))
        ctx.fillStyle = pattern
        ctx.fillRect(0, 0, THUMB_WIDTH, THUMB_HEIGHT)
      }
    } else {
      const scale = Math.max(THUMB_WIDTH / width, THUMB_HEIGHT / height)
      const w = width * scale
      const h = height * scale
      ctx.drawImage(bitmap, (THUMB_WIDTH - w) / 2, (THUMB_HEIGHT - h) / 2, w, h)
    }
    const swatch = new OffscreenCanvas(48, 48)
    const sctx = swatch.getContext('2d', { willReadFrequently: true })
    if (!sctx) return null
    sctx.drawImage(bitmap, 0, 0, 48, 48)
    const palette = paletteFromPixels(sctx.getImageData(0, 0, 48, 48).data)
    const thumbUrl = await blobToDataUrl(await thumb.convertToBlob({ type: 'image/webp', quality: 0.8 }))
    return { thumbUrl, ...palette, width, height }
  } catch {
    return null
  } finally {
    bitmap.close()
  }
}

/** An upload's still: its poster if it moves, else the image itself. */
export function analyzeUpload(record: WallpaperRecord): Promise<StillInfo | null> {
  const still = record.posterUrl || (record.kind === 'video' ? '' : record.dataUrl)
  return still ? analyzeStill(still) : Promise.resolve(null)
}
