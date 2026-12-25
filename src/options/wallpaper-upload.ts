// Turns a picked, dropped or pasted file into a stored wallpaper.
//
// Still images are decoded and re-encoded (downscaled, WebP) so storage and every page
// load stay light. Animated GIF/WebP/APNG and video are stored exactly as picked -
// a canvas only ever sees one frame, so re-encoding would freeze them - and get a still
// poster for when animation is paused.

import {
  MAX_EDGE, MIN_EDGE, blobToDataUrl, classifyUpload, fitScale, tooSmall,
  type StillInfo, type WallpaperRecord,
} from '../core/wallpaper'
import { analyzeUpload } from '../core/analyze'

export interface ProcessedUpload {
  record: WallpaperRecord
  /** Its thumbnail and colours, or null if they could not be made. */
  info: StillInfo | null
}

const POSTER_EDGE = 1600

async function decodeImage(blob: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(blob)
  } catch {
    throw new Error('That image couldn’t be opened. It may be damaged or in a format Chrome can’t show.')
  }
}

function canvasFrom(source: CanvasImageSource, width: number, height: number, maxEdge: number): HTMLCanvasElement {
  const scale = fitScale(width, height, maxEdge)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Couldn’t process that image.')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas
}

function encodeStill(canvas: HTMLCanvasElement, quality = 0.88): string {
  return canvas.toDataURL('image/webp', quality)
}

function once(target: EventTarget, ok: string, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    setTimeout(reject, ms)
    target.addEventListener(ok, () => resolve(), { once: true })
    target.addEventListener('error', reject, { once: true })
  })
}

async function finish(
  file: File,
  fields: Pick<WallpaperRecord, 'kind' | 'mime' | 'dataUrl' | 'posterUrl' | 'width' | 'height'>,
): Promise<ProcessedUpload> {
  const record: WallpaperRecord = { id: `up-${crypto.randomUUID()}`, name: file.name || 'Pasted image', bytes: file.size, ...fields }
  return { record, info: await analyzeUpload(record) }
}

async function processImage(file: File, blob: Blob, mime: string, animated: boolean): Promise<ProcessedUpload> {
  // Decoding an animation hands back its first frame, which becomes the poster.
  const img = await decodeImage(blob)
  const { width, height } = img
  if (animated) {
    const posterUrl = encodeStill(canvasFrom(img, width, height, POSTER_EDGE), 0.84)
    return finish(file, { kind: 'animated', mime, dataUrl: await blobToDataUrl(blob), posterUrl, width, height })
  }
  const canvas = canvasFrom(img, width, height, MAX_EDGE)
  return finish(file, { kind: 'image', mime: 'image/webp', dataUrl: encodeStill(canvas), posterUrl: '', width: canvas.width, height: canvas.height })
}

async function processVideo(file: File, blob: Blob, mime: string): Promise<ProcessedUpload> {
  const url = URL.createObjectURL(blob)
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  try {
    video.src = url
    try {
      await once(video, 'loadeddata', 20000)
    } catch {
      throw new Error('Chrome couldn’t play that video. Try an MP4 (H.264) or WebM file.')
    }
    const width = video.videoWidth
    const height = video.videoHeight
    if (!width || !height) throw new Error('Couldn’t read that file’s dimensions.')
    // Videos can't tile, so a small one is simply too small.
    if (tooSmall(width, height)) throw new Error(`That’s only ${width}×${height}. Wallpapers need to be at least ${MIN_EDGE}×${MIN_EDGE} to fill the window.`)
    if (Number.isFinite(video.duration) && video.duration > 0.2) {
      video.currentTime = Math.min(0.1, video.duration / 2)
      await once(video, 'seeked', 8000).catch(() => {})
    }
    const posterUrl = encodeStill(canvasFrom(video, width, height, POSTER_EDGE), 0.84)
    return await finish(file, { kind: 'video', mime, dataUrl: await blobToDataUrl(blob), posterUrl, width, height })
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}

/** Reads a file into a wallpaper, or throws an Error whose message can be shown as-is. */
export async function processUpload(file: File): Promise<ProcessedUpload> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const kind = classifyUpload(bytes, file.type, file.size)
  if ('error' in kind) throw new Error(kind.error)
  const blob = new Blob([bytes], { type: kind.mime })
  if (kind.kind === 'video') return processVideo(file, blob, kind.mime)
  return processImage(file, blob, kind.mime, kind.kind === 'animated')
}

/** The first image or video in a drop or paste - or whatever file there is, to say why it can't be used. */
export function fileFromTransfer(data: DataTransfer | null): File | null {
  const files = [...(data?.files ?? [])]
  return files.find((f) => f.type === '' || /^(image|video)\//.test(f.type)) ?? files[0] ?? null
}
