import type { Feature, NavigationState, Video } from '../types'
import { content, renderNotFound, currentSettings, onAppearance } from '../core/UIEngine'

import {
  extractPageError,
  extractWatchData,
  extractCommentsFromPage,
  fetchMoreComments,
  parseCountText,
  postCommentAPI,
  postCommentReplyAPI,
  performCommentAction,
  extractLikeStatus,
  localComment,
  fetchPlaylistPage,
  fetchBrowseContinuation,
  fetchSavePlaylists,
  setVideoInPlaylist,
  createPlaylistWithVideo,
  type CommentItem,
  type SavePlaylist,
} from '../core/DataExtractor'
import { linkTo } from '../core/PageManager'
import { h, avatar } from '../ui/dom'
import { UI_LOCALE } from '../ui/routes'
import { icon } from '../ui/icons'
import { setCrumbs } from './shell'


const PLAYER_SELECTORS = [
  'ytd-player',
  '#movie_player',
  '#player-container',
  '#player',
  '.html5-video-player',
]

let movedPlayer: HTMLElement | null = null
let originalParent: HTMLElement | null = null
let originalSibling: Node | null = null
let playerWatcher: MutationObserver | null = null
let playerTimeout: number | undefined
// Ends every listener that belongs to the moved player.
let playerListeners: AbortController | null = null
let likeObserver: MutationObserver | null = null
// What the DOM last reported, so the observer can tell a real toggle from the unreliable
// value YouTube renders initially.
let likeDomBaseline: boolean | null = null
let likeWaitObserver: MutationObserver | null = null
let likeClickWait: MutationObserver | null = null
let commentsWaitObserver: MutationObserver | null = null
let commentsOpen = false
let commentsSection: HTMLElement | null = null
let commentsBtnEl: HTMLButtonElement | null = null
let commentsObserver: MutationObserver | null = null
let renderTimer: number | null = null
let dataCommentCount = ''
let commentsDisabled = false
let dataRefreshAttempted = false
let dataRefreshPending = false
let moreToken: string | null = null
let dataComments: CommentItem[] = []
let createParams: string | null = null
const commentReplies = new Map<string, CommentItem[]>()
const commentRepliesNextToken = new Map<string, string | null>()
const expandedReplies = new Set<string>()

let watchSide: HTMLElement | null = null
let unsubWatchAppearance: (() => void) | null = null

let playlistPanel: HTMLElement | null = null
let playlistVideos: Video[] = []
let playlistTitle = ''
let playlistToken: string | null = null
let playlistCurrentId: string | null = null

// Waits for a native YouTube element to appear, then hands off. Bounded on purpose:
// an element that never shows up (signed out, comments disabled, markup changed)
// otherwise leaves a MutationObserver running against all of document.body - one of
// the busiest DOMs on the web - for the rest of the page's life.
function waitForNative(found: () => boolean, onFound: () => void, timeout = 15000): MutationObserver {
  const obs = new MutationObserver(() => {
    if (!found()) return
    obs.disconnect()
    onFound()
  })
  obs.observe(document.body, { childList: true, subtree: true })
  window.setTimeout(() => obs.disconnect(), timeout)
  return obs
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.closest !== 'function') return false
  return !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
}

function findNativeComments(): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>('ytd-comments') ??
    document.querySelector<HTMLElement>('#comments')
  )
}

async function refreshCommentsFromData() {
  const list = commentsSection?.querySelector<HTMLElement>('.df-comment-list')
  if (!list) return
  if (dataComments.length > 0) {
    rerenderCommentList()
    return
  }
  if (dataRefreshAttempted || dataRefreshPending) return
  dataRefreshPending = true
  const { count, comments, token, createParams: params, disabled } = await extractCommentsFromPage()
  dataRefreshPending = false
  dataRefreshAttempted = true
  if (!commentsSection?.isConnected) return
  if (disabled) {
    commentsDisabled = true
    renderComments(list, [])
    return
  }
  if (comments.length > 0) {
    dataComments = comments
    moreToken = token
    rerenderCommentList()
  }
  if (params) createParams = params
  if (count) {
    dataCommentCount = count
    updateCommentsToggle()
  }
}

function renderMoreButton(list: HTMLElement) {
  list.querySelector('.df-comment-more')?.remove()
  if (!moreToken) return
  const btn = h('button', { class: 'df-btn df-comment-more', type: 'button', text: 'More comments' })
  btn.onclick = async () => {
    if (!moreToken || btn.disabled) return
    btn.disabled = true
    const { count, comments, token } = await fetchMoreComments(moreToken)
    moreToken = token
    if (count) {
      dataCommentCount = count
      updateCommentsToggle()
    }
    if (commentsSection?.isConnected) {
      dataComments = [...dataComments, ...comments]
      // Append only the new page. Re-rendering the full list was O(n) per page and threw
      // away every already-built item to produce the identical DOM.
      btn.remove()
      for (const c of comments) list.appendChild(renderCommentItem(c))
      renderMoreButton(list)
    }
  }
  list.appendChild(btn)
}

function playerContainer(): HTMLElement | null {
  if (!movedPlayer) return null
  return movedPlayer.querySelector<HTMLElement>('.html5-video-player') ?? movedPlayer
}

function toggleFullscreen() {
  const el = playerContainer()
  if (!el) return
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {})
  } else {
    el.requestFullscreen?.().catch(() => {})
  }
}

function findPlayer(): HTMLElement | null {
  for (const sel of PLAYER_SELECTORS) {
    const el = document.querySelector<HTMLElement>(sel)
    if (el) return el
  }
  return null
}

function fitPlayer() {
  if (!movedPlayer) return
  movedPlayer.style.width = ''
  movedPlayer.style.height = ''
  const container = movedPlayer.querySelector<HTMLElement>('.html5-video-player')
  if (container) {
    container.style.width = ''
    container.style.height = ''
  }
}

function syncPlayerAspect() {
  const el = playerContainer()
  if (!el) return
  if (document.fullscreenElement) return
  const width = el.clientWidth
  if (width <= 0) return
  const video = el.querySelector('video')
  let ratio = 9 / 16
  if (video?.videoWidth && video.videoHeight) {
    ratio = video.videoHeight / video.videoWidth
  }
  // Tall (9:16 shorts) videos are clamped by max-height in CSS, not here: any
  // scroll-position-dependent cap feeds back through this element's own height.
  el.style.height = `${Math.round(width * ratio)}px`
}

function bindAspectSync(signal: AbortSignal) {
  const video = movedPlayer?.querySelector('video')
  if (!video) return
  video.addEventListener('resize', syncPlayerAspect, { signal })
  video.addEventListener('loadedmetadata', syncPlayerAspect, { signal })
  const ro = new ResizeObserver(syncPlayerAspect)
  ro.observe(playerContainer()!)
  signal.addEventListener('abort', () => ro.disconnect())
}

const LIKE_SELECTORS = [
  'ytd-segmented-like-dislike-button-renderer ytd-toggle-button-renderer button#button',
  'ytd-segmented-like-dislike-button-renderer ytd-toggle-button-renderer',
  'ytd-segmented-like-dislike-button-renderer',
  '#top-level-buttons-computed ytd-toggle-button-renderer[like-button] button#button',
  '#top-level-buttons-computed ytd-toggle-button-renderer[like-button]',
  '#top-level-buttons-computed button[aria-pressed]',
]

function nativeLikeEl(): HTMLElement | null {
  for (const sel of LIKE_SELECTORS) {
    const el = document.querySelector<HTMLElement>(sel)
    if (el) return el
  }
  return null
}

function nativeLikeState(): boolean {
  const el = nativeLikeEl()
  if (!el) return false
  const btn = el.querySelector<HTMLElement>('button[aria-pressed], button[aria-label]')
  const target = btn ?? el
  if (target.getAttribute('aria-pressed') === 'true') return true
  return /unlike/i.test(target.getAttribute('aria-label') ?? '')
}

function setLikeUi(btn: HTMLButtonElement, liked: boolean) {
  btn.classList.toggle('df-on', liked)
  btn.setAttribute('aria-pressed', String(liked))
  btn.replaceChildren(icon('thumb'), liked ? 'Liked' : 'Like')
}

function syncLikeState(btn: HTMLButtonElement) {
  likeDomBaseline = nativeLikeState()
  setLikeUi(btn, likeDomBaseline)
}

// The initial state comes from the payload (paintInitialLikeState), not from here. The
// DOM's *first* value is not trustworthy: on a watch page opened inside a playlist it
// reads "not liked" for a video that is liked. So the observer only follows the DOM once
// it actually changes from what it said when we attached - which is a real like/unlike,
// whether it came from our button or from YouTube's own.
function watchLikeState(btn: HTMLButtonElement) {
  likeObserver?.disconnect()
  const target = nativeLikeEl()
  if (target) {
    likeDomBaseline = nativeLikeState()
    likeObserver = new MutationObserver(() => {
      const now = nativeLikeState()
      if (now === likeDomBaseline) return
      likeDomBaseline = now
      setLikeUi(btn, now)
    })
    likeObserver.observe(target, {
      attributes: true,
      subtree: true,
      attributeFilter: ['aria-pressed', 'aria-label'],
    })
    return
  }
  likeWaitObserver?.disconnect()
  likeWaitObserver = waitForNative(() => !!nativeLikeEl(), () => watchLikeState(btn))
}

// Payload first, DOM only as a fallback when the page carries no like status at all.
function paintInitialLikeState(btn: HTMLButtonElement) {
  const status = extractLikeStatus()
  setLikeUi(btn, status !== null ? status === 'LIKE' : nativeLikeState())
}

function clickLikeTarget(btn: HTMLButtonElement, target: HTMLElement) {
  const wasLiked = nativeLikeState()
  likeDomBaseline = !wasLiked
  setLikeUi(btn, !wasLiked)
  target.click()
  window.setTimeout(() => syncLikeState(btn), 600)
}

function clickNativeLike(btn: HTMLButtonElement) {
  const target = nativeLikeEl()
  if (target) {
    clickLikeTarget(btn, target)
    return
  }
  console.warn('[Dumbify] native like button not found')
  likeClickWait?.disconnect()
  likeClickWait = waitForNative(() => !!nativeLikeEl(), () => clickLikeTarget(btn, nativeLikeEl()!), 2000)
}

// Saving goes straight through InnerTube (playlist/get_add_to_playlist +
// browse/edit_playlist). The old path drove YouTube's own save dialog and scraped it
// for a "Watch later" row, which only ever reached that one playlist and broke every
// time the dialog's markup moved.
let savePicker: HTMLElement | null = null
let savePickerClose: (() => void) | null = null

function closeSavePicker() {
  savePickerClose?.()
}

function paintSaveButton(btn: HTMLButtonElement, playlists: SavePlaylist[]) {
  const saved = playlists.some((p) => p.saved)
  btn.classList.toggle('df-on', saved)
  btn.replaceChildren(icon('bookmark'), saved ? 'Saved' : 'Save')
}

function renderSaveRow(
  p: SavePlaylist,
  videoId: string,
  btn: HTMLButtonElement,
  all: SavePlaylist[]
): HTMLElement {
  const row = h('button', { class: 'df-save-row', type: 'button', role: 'checkbox' },
    h('span', { class: 'df-save-row-box', 'aria-hidden': 'true' }, icon('check')),
    h('span', { class: 'df-save-row-name', text: p.title }),
  )

  const paint = () => {
    row.setAttribute('aria-checked', String(p.saved))
    row.classList.toggle('df-save-row--on', p.saved)
  }
  paint()

  row.onclick = async () => {
    if (row.disabled) return
    row.disabled = true
    const next = !p.saved
    p.saved = next
    paint()
    paintSaveButton(btn, all)

    const ok = await setVideoInPlaylist(p.id, videoId, next)
    if (!ok) {
      p.saved = !next
      paint()
      paintSaveButton(btn, all)
      row.classList.add('df-save-row--failed')
      window.setTimeout(() => row.classList.remove('df-save-row--failed'), 1500)
    }
    row.disabled = false
  }
  return row
}

// The "+ New playlist" footer, which swaps in place for a name + visibility form the
// way youtube.com's own save dialog does.
function renderCreateFooter(
  panel: HTMLElement,
  videoId: string,
  btn: HTMLButtonElement,
  all: SavePlaylist[]
): HTMLElement {
  const open = h('button', { class: 'df-save-row df-save-create-open', type: 'button' }, icon('plus'), 'New playlist')
  const footer = h('div', { class: 'df-save-create' }, open)

  open.onclick = () => {
    const name = h('input', { class: 'df-save-create-name', type: 'text', placeholder: 'Playlist name', 'aria-label': 'Playlist name', maxlength: '150' })
    const privacy = h('select', { class: 'df-select df-save-create-privacy', 'aria-label': 'Visibility' },
      h('option', { value: 'PRIVATE', text: 'Private' }),
      h('option', { value: 'UNLISTED', text: 'Unlisted' }),
      h('option', { value: 'PUBLIC', text: 'Public' }),
    )
    const create = h('button', { class: 'df-btn df-btn-primary df-save-create-submit', type: 'submit', disabled: true, text: 'Create' })
    const cancel = h('button', { class: 'df-btn df-save-create-cancel', type: 'button', text: 'Cancel' })
    const error = h('p', { class: 'df-save-create-error' })
    const form = h('form', { class: 'df-save-create-form' }, name, privacy, h('div', { class: 'df-save-create-actions' }, create, cancel), error)
    footer.replaceChildren(form)
    name.focus()

    name.oninput = () => {
      create.disabled = !name.value.trim()
      error.textContent = ''
    }

    cancel.onclick = () => {
      footer.replaceWith(renderCreateFooter(panel, videoId, btn, all))
    }

    form.onsubmit = async (e) => {
      e.preventDefault()
      const title = name.value.trim()
      if (!title || create.disabled) return
      create.disabled = true
      cancel.disabled = true
      create.textContent = 'Creating…'
      error.textContent = ''

      const made = await createPlaylistWithVideo(title, videoId, privacy.value as 'PRIVATE' | 'UNLISTED' | 'PUBLIC')
      if (savePicker !== panel) return
      if (!made) {
        create.disabled = false
        cancel.disabled = false
        create.textContent = 'Create'
        error.textContent = "Couldn't create that playlist"
        return
      }

      all.push(made)
      panel.insertBefore(renderSaveRow(made, videoId, btn, all), footer)
      paintSaveButton(btn, all)
      footer.replaceWith(renderCreateFooter(panel, videoId, btn, all))
    }
  }

  return footer
}

function toggleSavePicker(btn: HTMLButtonElement, videoId: string) {
  if (savePicker) {
    closeSavePicker()
    return
  }

  const status = h('p', { class: 'df-save-picker-status', text: 'Loading your playlists…' })
  const panel = h('div', { class: 'df-save-picker', role: 'dialog', 'aria-label': 'Save to playlist' }, status)
  savePicker = panel
  btn.parentElement!.appendChild(panel)

  const onDocClick = (e: MouseEvent) => {
    const t = e.target as Node
    if (panel.contains(t) || btn.contains(t)) return
    closeSavePicker()
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') closeSavePicker()
  }
  savePickerClose = () => {
    document.removeEventListener('click', onDocClick, true)
    document.removeEventListener('keydown', onKey)
    panel.remove()
    savePicker = null
    savePickerClose = null
  }
  document.addEventListener('click', onDocClick, true)
  document.addEventListener('keydown', onKey)

  fetchSavePlaylists(videoId).then((playlists) => {
    if (savePicker !== panel) return
    if (!playlists.length) {
      status.textContent = 'No playlists yet. Sign in to YouTube to save videos.'
      return
    }
    panel.replaceChildren()
    paintSaveButton(btn, playlists)
    playlists.forEach((p) => panel.appendChild(renderSaveRow(p, videoId, btn, playlists)))
    panel.appendChild(renderCreateFooter(panel, videoId, btn, playlists))
  })
}

let moveCheck: number | undefined
let moveSafety: number | undefined

function playerReady(el: HTMLElement): boolean {
  const video = el.querySelector('video')
  return !!video && (!!video.currentSrc || video.readyState > 0)
}

function checkPlaybackHealth() {
  window.setTimeout(() => {
    const video = movedPlayer?.querySelector('video')
    if (!video || !movedPlayer) return
    if (video.readyState === 0 && video.currentSrc && !video.error) {
      video.load()
    }
  }, 4000)
}

// YouTube's own fullscreen takes the whole document, which here is the reading view. Every
// way into it is answered with the player instead.
function bindFullscreen(signal: AbortSignal) {
  const onChange = () => {
    const container = playerContainer()
    if (container) container.classList.toggle('ytp-fullscreen', !!document.fullscreenElement)
    if (!document.fullscreenElement) {
      requestAnimationFrame(() => {
        fitPlayer()
        syncPlayerAspect()
      })
    }
  }
  const onClick = (e: Event) => {
    const target = e.target as HTMLElement | null
    const hit = e.type === 'dblclick'
      ? movedPlayer?.contains(target) && !target?.closest('.ytp-chrome-bottom, .ytp-popup')
      : target?.closest?.('.ytp-fullscreen-button')
    if (!hit) return
    e.preventDefault()
    e.stopImmediatePropagation()
    toggleFullscreen()
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'f' && e.key !== 'F') return
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (isTypingTarget(e.target)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    toggleFullscreen()
  }
  document.addEventListener('fullscreenchange', onChange, { signal })
  document.addEventListener('click', onClick, { capture: true, signal })
  document.addEventListener('dblclick', onClick, { capture: true, signal })
  document.addEventListener('keydown', onKey, { capture: true, signal })
}

function stopWaitingForPlayer() {
  playerWatcher?.disconnect()
  playerWatcher = null
  window.clearTimeout(playerTimeout)
  window.clearInterval(moveCheck)
  window.clearTimeout(moveSafety)
  moveCheck = undefined
}

function movePlayerNow(target: HTMLElement, el: HTMLElement) {
  stopWaitingForPlayer()
  originalParent = el.parentElement
  originalSibling = el.nextSibling
  el.classList.add('df-native-player')
  target.appendChild(el)
  movedPlayer = el
  fitPlayer()
  playerListeners = new AbortController()
  bindAspectSync(playerListeners.signal)
  bindFullscreen(playerListeners.signal)
  checkPlaybackHealth()
}

function movePlayerInto(target: HTMLElement) {
  if (movedPlayer) {
    if (movedPlayer.parentElement !== target) target.appendChild(movedPlayer)
    fitPlayer()
    return
  }
  const el = findPlayer()
  if (!el) return
  if (playerReady(el)) {
    movePlayerNow(target, el)
    return
  }
  if (moveCheck !== undefined) return
  moveCheck = window.setInterval(() => {
    const el2 = findPlayer()
    if (el2 && playerReady(el2)) movePlayerNow(target, el2)
  }, 250)
  moveSafety = window.setTimeout(() => {
    window.clearInterval(moveCheck)
    moveCheck = undefined
    const el2 = findPlayer()
    if (el2) movePlayerNow(target, el2)
  }, 3000)
}

function restorePlayer() {
  stopWaitingForPlayer()
  likeObserver?.disconnect()
  likeObserver = null
  likeWaitObserver?.disconnect()
  likeWaitObserver = null
  likeClickWait?.disconnect()
  likeDomBaseline = null
  playerListeners?.abort()
  playerListeners = null
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {})
  }
  if (movedPlayer && originalParent) {
    const video = movedPlayer.querySelector('video')
    if (video) video.pause()
    originalParent.insertBefore(movedPlayer, originalSibling)
    movedPlayer.classList.remove('df-native-player')
    fitPlayer()
  }
  movedPlayer = null
  originalParent = null
  originalSibling = null
}

function extractComments(): CommentItem[] {
  const nodes = document.querySelectorAll<HTMLElement>(
    'ytd-comment-thread-renderer ytd-comment-renderer'
  )
  const list: CommentItem[] = []
  nodes.forEach((t) => {
    const text = t.querySelector('#content-text')?.textContent?.trim() ?? ''
    if (!text) return
    const likes = t.querySelector('#vote-count-middle')?.textContent?.trim() ?? ''
    const likeVal = likes && likes !== '0' ? likes : ''
    list.push({
      author: t.querySelector('#author-text')?.textContent?.trim() ?? 'Unknown',
      time: t.querySelector('#published-time-text')?.textContent?.trim() ?? '',
      text,
      likesLiked: likeVal,
      likesNotliked: likeVal,
      commentId: null,
      stateKey: null,
      liked: false,
      likeAction: null,
      unlikeAction: null,
      replyParams: null,
      replyCount: 0,
      repliesToken: null,
      signedOut: false,
      justPosted: false,
    })
  })
  return list
}

// Posting goes through the API only. The previous native path drove YouTube's own
// composer via execCommand + a simulated submit click, then resolved 'ok' on a 400ms
// timer regardless of what actually happened - so a comment that never posted still
// reported "Posted", and when it fell back to the API the timer beat the request and
// reported success while it was still in flight. postCommentViaApi returns the real
// outcome, so the button can tell the truth.
async function postCommentViaApi(comment: string): Promise<'ok' | 'signin' | 'failed'> {
  let params = createParams
  if (!params) {
    params = (await extractCommentsFromPage()).createParams
    if (params) createParams = params
  }
  if (!params) {
    console.warn('[Dumbify] cannot post: not signed in to YouTube (no createCommentParams)')
    return 'signin'
  }
  let ok = await postCommentAPI(comment, params)
  if (!ok) {
    const fresh = (await extractCommentsFromPage()).createParams
    if (fresh && fresh !== createParams) {
      createParams = fresh
      ok = await postCommentAPI(comment, fresh)
    }
  }
  if (ok) {
    dataComments = [localComment('You', comment), ...dataComments]
    // dataCommentCount is the abbreviated form ("1.2K"), so stripping non-digits and
    // incrementing turned 1.2K into 13. Only a plain integer can be counted up; anything
    // abbreviated stays as it is until the next real count arrives.
    if (/^\d+$/.test(dataCommentCount)) dataCommentCount = String(Number(dataCommentCount) + 1)
    updateCommentsToggle()
    rerenderCommentList()
  } else {
    console.warn('[Dumbify] comment post failed (not signed in?)')
  }
  return ok ? 'ok' : 'failed'
}

function paintCommentLike(btn: HTMLButtonElement, c: CommentItem) {
  const count = c.liked ? c.likesLiked : c.likesNotliked
  btn.classList.toggle('df-liked', c.liked)
  btn.setAttribute('aria-pressed', String(c.liked))
  btn.setAttribute('aria-label', c.liked ? 'Unlike comment' : 'Like comment')
  btn.replaceChildren(icon('thumb'), count || (c.liked ? 'Liked' : 'Like'))
}

function showCommentNotice(anchor: HTMLElement, message: string) {
  const note = h('span', { class: 'df-comment-notice', role: 'status', text: message })
  anchor.insertAdjacentElement('afterend', note)
  window.setTimeout(() => note.remove(), 2500)
}

function rerenderCommentList() {
  const list = commentsSection?.querySelector<HTMLElement>('.df-comment-list')
  if (!list || !commentsSection?.isConnected) return
  renderComments(list, dataComments)
  renderMoreButton(list)
}

async function handleCommentLike(c: CommentItem, btn: HTMLButtonElement) {
  if (btn.disabled) return
  const action = c.liked ? c.unlikeAction : c.likeAction
  if (!action) {
    const msg = c.justPosted
      ? 'Reload to like this comment'
      : c.signedOut
        ? 'Sign in on YouTube to like comments'
        : 'Liking isn’t available for this comment'
    showCommentNotice(btn, msg)
    return
  }
  btn.disabled = true
  const result = await performCommentAction(action, c.stateKey)
  btn.disabled = false
  if (!result.ok) {
    showCommentNotice(btn, 'Couldn’t update that like')
    return
  }
  c.liked = result.liked ?? !c.liked
  paintCommentLike(btn, c)
}

// Grows with its text rather than scrolling inside a one-line box.
function autoGrow(input: HTMLTextAreaElement) {
  input.addEventListener('input', () => {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`
  })
}

function toggleReplyBox(c: CommentItem, host: HTMLElement) {
  const existing = host.querySelector<HTMLElement>('.df-comment-reply-box')
  if (existing) {
    existing.remove()
    return
  }
  const input = h('textarea', { class: 'df-comment-input', rows: '1', placeholder: `Reply to ${c.author}…`, 'aria-label': `Reply to ${c.author}` })
  autoGrow(input)
  const submit = h('button', { class: 'df-btn df-btn-primary df-comment-submit', type: 'button', text: 'Reply' })
  submit.onclick = async () => {
    const text = input.value.trim()
    if (!text || submit.disabled) return
    if (!c.replyParams) {
      const msg = c.justPosted
        ? 'Reload to reply to this comment'
        : c.signedOut
          ? 'Sign in on YouTube to reply'
          : 'Replies are turned off for this comment'
      showCommentNotice(submit, msg)
      return
    }
    submit.disabled = true
    submit.textContent = 'Posting…'
    const ok = await postCommentReplyAPI(text, c.replyParams)
    if (ok) {
      await addLocalReply(c, text)
    } else {
      submit.disabled = false
      submit.textContent = 'Reply'
      showCommentNotice(submit, 'Couldn’t post that reply')
    }
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit.click()
  })
  host.appendChild(h('div', { class: 'df-comment-reply-box' }, input, submit))
  input.focus()
}

async function addLocalReply(parent: CommentItem, text: string) {
  if (!parent.commentId) return
  let existing = commentReplies.get(parent.commentId)
  if (!existing) {
    if (parent.repliesToken) {
      const { comments, token: nextToken } = await fetchMoreComments(parent.repliesToken)
      existing = comments
      commentRepliesNextToken.set(parent.commentId, nextToken)
    } else {
      existing = []
    }
  }
  commentReplies.set(parent.commentId, [localComment('You', text), ...existing])
  expandedReplies.add(parent.commentId)
  parent.replyCount += 1
  rerenderCommentList()
}

async function toggleReplies(c: CommentItem) {
  if (!c.commentId) return
  if (expandedReplies.has(c.commentId)) {
    expandedReplies.delete(c.commentId)
    rerenderCommentList()
    return
  }
  expandedReplies.add(c.commentId)
  if (!commentReplies.has(c.commentId) && c.repliesToken) {
    rerenderCommentList()
    const { comments, token: nextToken } = await fetchMoreComments(c.repliesToken)
    commentReplies.set(c.commentId, comments)
    commentRepliesNextToken.set(c.commentId, nextToken)
  }
  rerenderCommentList()
}

function renderRepliesInto(container: HTMLElement, c: CommentItem) {
  container.replaceChildren()
  if (!c.commentId) return
  const replies = commentReplies.get(c.commentId)
  if (!replies) {
    container.appendChild(h('p', { class: 'df-comment-empty', text: 'Loading replies…' }))
    return
  }
  replies.forEach((r) => container.appendChild(renderCommentItem(r, 1)))
  const nextToken = commentRepliesNextToken.get(c.commentId)
  if (nextToken) {
    const more = h('button', { class: 'df-btn df-comment-more', type: 'button', text: 'More replies' })
    more.onclick = async () => {
      if (more.disabled || !c.commentId) return
      more.disabled = true
      const { comments, token: next } = await fetchMoreComments(nextToken)
      commentReplies.set(c.commentId, [...(commentReplies.get(c.commentId) ?? []), ...comments])
      commentRepliesNextToken.set(c.commentId, next)
      renderRepliesInto(container, c)
    }
    container.appendChild(more)
  }
}

function renderCommentItem(c: CommentItem, depth = 0): HTMLElement {
  const body = h('div', { class: 'df-comment-body' },
    h('p', { class: 'df-comment-meta' },
      h('span', { class: 'df-comment-author', text: c.author }),
      c.time ? h('span', { class: 'df-comment-time', text: c.time }) : null,
    ),
    h('p', { class: 'df-comment-text', text: c.text }),
  )

  const likeBtn = h('button', { class: 'df-comment-action', type: 'button' })
  paintCommentLike(likeBtn, c)
  likeBtn.onclick = () => handleCommentLike(c, likeBtn)

  const replyBoxHost = h('div', { class: 'df-comment-reply-box-host' })
  const replyBtn = h('button', { class: 'df-comment-action', type: 'button' }, icon('comment'), 'Reply')
  replyBtn.onclick = () => toggleReplyBox(c, replyBoxHost)

  body.append(h('div', { class: 'df-comment-actions' }, likeBtn, replyBtn), replyBoxHost)

  const hasLocalReplies = !!c.commentId && commentReplies.has(c.commentId)
  if (depth === 0 && c.commentId && (c.repliesToken || c.replyCount > 0 || hasLocalReplies)) {
    const isOpen = expandedReplies.has(c.commentId)
    const label = isOpen ? 'Hide replies' : `${c.replyCount > 0 ? c.replyCount + ' ' : ''}${c.replyCount === 1 ? 'reply' : 'replies'}`
    const toggle = h('button', { class: 'df-comment-replies-toggle', type: 'button', 'aria-expanded': String(isOpen) }, icon(isOpen ? 'chevronDown' : 'chevron'), label)
    toggle.onclick = () => toggleReplies(c)
    body.appendChild(toggle)

    const repliesContainer = h('div', { class: 'df-comment-replies' })
    body.appendChild(repliesContainer)
    if (isOpen) renderRepliesInto(repliesContainer, c)
  }

  return h('article', { class: depth > 0 ? 'df-comment df-comment-reply' : 'df-comment' }, avatar(c.author), body)
}

function renderComments(list: HTMLElement, source: CommentItem[] | null = null) {
  const comments = source ?? extractComments()
  list.replaceChildren()
  if (comments.length === 0) {
    // A video with comments turned off and one nobody has commented on both render
    // zero comments; only the off case has YouTube's own message element (or the
    // extractor's flag) to tell them apart.
    const off = commentsDisabled || !!document.querySelector('ytd-comments ytd-message-renderer')
    const composer = commentsSection?.querySelector<HTMLElement>('.df-comment-composer')
    if (composer) composer.style.display = off ? 'none' : ''
    list.appendChild(h('p', { class: 'df-comment-empty', text: off ? 'Comments are turned off for this video.' : 'No comments yet. Start the conversation.' }))
    return
  }
  const composer = commentsSection?.querySelector<HTMLElement>('.df-comment-composer')
  if (composer) composer.style.display = ''
  comments.forEach((c) => list.appendChild(renderCommentItem(c)))
}

function buildCommentsSection(): HTMLElement {
  const input = h('textarea', { class: 'df-comment-input', rows: '1', placeholder: 'Add a comment…', 'aria-label': 'Add a comment' })
  autoGrow(input)

  const postBtn = h('button', { class: 'df-btn df-btn-primary df-comment-submit', type: 'button', text: 'Post' })
  postBtn.onclick = async () => {
    const text = input.value.trim()
    if (!text || postBtn.disabled) return
    input.value = ''
    input.style.height = ''
    postBtn.disabled = true
    postBtn.textContent = 'Posting…'
    const r = await postCommentViaApi(text)
    postBtn.textContent = r === 'ok' ? 'Posted' : r === 'signin' ? 'Sign in to post' : 'Couldn’t post'
    window.setTimeout(() => {
      postBtn.disabled = false
      postBtn.textContent = 'Post'
    }, 1500)
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) postBtn.click()
  })

  const list = h('div', { class: 'df-comment-list' })
  const section = h('section', { class: 'df-comments', 'aria-label': 'Comments' },
    h('h2', { class: 'df-comments-title', text: 'Comments' }),
    h('div', { class: 'df-comment-composer' }, input, postBtn),
    list,
  )

  commentsSection = section
  renderComments(list)
  watchComments()

  return section
}

function toggleComments() {
  commentsOpen = !commentsOpen
  if (commentsOpen) {
    if (!commentsSection) {
      commentsSection = buildCommentsSection()
      watchSide!.appendChild(commentsSection)
      if (!sideBySide()) commentsSection.scrollIntoView({ block: 'start', behavior: 'smooth' })
      refreshCommentsFromData()
    }
  } else if (commentsSection) {
    commentsObserver?.disconnect()
    commentsObserver = null
    commentsSection.remove()
    commentsSection = null
  }
  updateCommentsToggle()
}

function commentCount(): string {
  if (dataCommentCount) return dataCommentCount
  const el = document.querySelector<HTMLElement>('ytd-comments-header-renderer #count')
  if (el?.textContent) return parseCountText(el.textContent)
  return ''
}

function updateCommentsToggle() {
  const count = commentCount()
  const title = commentsSection?.querySelector('.df-comments-title')
  if (title) title.textContent = count ? `Comments · ${count}` : 'Comments'
  if (!commentsBtnEl) return
  commentsBtnEl.replaceChildren(icon('comment'), count ? `Comments · ${count}` : 'Comments')
  commentsBtnEl.classList.toggle('df-on', commentsOpen)
  commentsBtnEl.setAttribute('aria-expanded', String(commentsOpen))
}

function scheduleRender() {
  if (renderTimer !== null) window.clearTimeout(renderTimer)
  renderTimer = window.setTimeout(() => {
    renderTimer = null
    const list = commentsSection?.querySelector<HTMLElement>('.df-comment-list')
    if (list && commentsSection?.isConnected) {
      if (dataComments.length > 0) {
        renderComments(list, dataComments)
        renderMoreButton(list)
      } else {
        renderComments(list)
      }
    }
    updateCommentsToggle()
  }, 300)
}

function watchComments() {
  const commentsNative = findNativeComments()
  if (commentsNative) {
    commentsObserver?.disconnect()
    commentsObserver = new MutationObserver(scheduleRender)
    commentsObserver.observe(commentsNative, { childList: true, subtree: true })
    updateCommentsToggle()
    return
  }
  commentsWaitObserver?.disconnect()
  commentsWaitObserver = waitForNative(() => !!findNativeComments(), () => watchComments())
}

function resetComments() {
  commentsOpen = false
  commentsSection = null
  commentsBtnEl = null
  commentsObserver?.disconnect()
  commentsObserver = null
  commentsWaitObserver?.disconnect()
  commentsWaitObserver = null
  if (renderTimer !== null) {
    window.clearTimeout(renderTimer)
    renderTimer = null
  }
  dataCommentCount = ''
  commentsDisabled = false
  dataRefreshAttempted = false
  dataRefreshPending = false
  moreToken = null
  dataComments = []
  createParams = null
  commentReplies.clear()
  commentRepliesNextToken.clear()
  expandedReplies.clear()
}

function resetPlaylist() {
  playlistPanel = null
  playlistVideos = []
  playlistTitle = ''
  playlistToken = null
  playlistCurrentId = null
}

function renderPlaylistItem(video: Video, index: number, current: boolean): HTMLElement {
  const item = h('a', { class: 'df-playlist-item' + (current ? ' df-playlist-item--current' : '') },
    h('span', { class: 'df-playlist-item-num', text: current ? '▶' : String(index + 1) }),
    h('div', { class: 'df-playlist-item-info' },
      h('p', { class: 'df-playlist-item-title', text: video.title || 'Untitled' }),
      h('p', { class: 'df-playlist-item-channel', text: video.channel }),
    ),
  )
  if (current) item.setAttribute('aria-current', 'true')
  else {
    const listParam = new URLSearchParams(location.search).get('list')
    linkTo(item, listParam ? `/watch?v=${video.id}&list=${listParam}` : `/watch?v=${video.id}`)
  }
  return item
}

function renderPlaylistPanel() {
  if (!playlistPanel) return
  playlistPanel.replaceChildren()

  const currentVideoId = playlistCurrentId ?? new URLSearchParams(location.search).get('v')
  const position = playlistVideos.findIndex((v) => v.id === currentVideoId)
  const header = h('div', { class: 'df-playlist-header' }, icon('playlists'),
    h('span', { text: playlistTitle || 'Playlist' }))
  if (position >= 0) header.append(h('span', { class: 'df-group-count', text: `${position + 1} / ${playlistVideos.length}${playlistToken ? '+' : ''}` }))
  playlistPanel.appendChild(header)

  playlistVideos.forEach((v, i) => {
    playlistPanel!.appendChild(renderPlaylistItem(v, i, v.id === currentVideoId))
  })

  if (playlistToken) {
    const loadMore = h('button', { class: 'df-playlist-load-more', type: 'button', text: 'Load more' })
    loadMore.onclick = async () => {
      if (!playlistToken || loadMore.disabled) return
      loadMore.disabled = true
      loadMore.textContent = 'Loading…'
      const result = await fetchBrowseContinuation(playlistToken)
      if (!result.videos.length) {
        // Nothing more to page through - say so rather than sitting on "Loading…".
        playlistToken = null
        loadMore.remove()
        return
      }
      playlistVideos = [...playlistVideos, ...result.videos]
      playlistToken = result.token
      renderPlaylistPanel()
    }
    playlistPanel.appendChild(loadMore)
  }

  // Scroll to current item, inside the panel only - scrollIntoView would drag the whole
  // page along with it.
  requestAnimationFrame(() => {
    const current = playlistPanel?.querySelector<HTMLElement>('.df-playlist-item--current')
    if (current && playlistPanel) playlistPanel.scrollTop = current.offsetTop - playlistPanel.clientHeight / 2
  })
}

async function loadPlaylistSidebar(playlistId: string, currentVideoId: string) {
  playlistCurrentId = currentVideoId
  const result = await fetchPlaylistPage(playlistId)
  if (!playlistPanel?.isConnected) return
  playlistVideos = result.videos
  playlistTitle = result.title
  playlistToken = result.token
  renderPlaylistPanel()
}

// Split puts the playlist and comments beside the video - only where there is room.
function sideBySide(): boolean {
  return currentSettings().watchLayout === 'split' && window.matchMedia('(min-width: 1100px)').matches
}

function formatPublished(published: string): string {
  // publishDate carries the uploader's own offset ("2009-10-24T23:57:33-07:00").
  // new Date() + toLocaleDateString would re-render it in the viewer's timezone and
  // shift the day, so take the calendar date straight from the string.
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(published)
  const d = ymd ? new Date(+ymd[1], +ymd[2] - 1, +ymd[3]) : new Date(published)
  if (isNaN(d.getTime())) return published
  return d.toLocaleDateString(UI_LOCALE, { month: 'short', day: 'numeric', year: 'numeric' })
}

let builtVideoId: string | null = null

function buildWatchPage(nav: NavigationState) {
  builtVideoId = nav.videoId
  content.replaceChildren()
  resetComments()
  resetPlaylist()
  closeSavePicker()
  unsubWatchAppearance?.()
  unsubWatchAppearance = null

  const pageError = extractPageError()
  if (pageError) {
    renderNotFound(pageError)
    return
  }

  const hasPlaylist = !!nav.playlistId
  const mainCol = h('div', { class: 'df-watch-main' })
  const side = h('aside', { class: 'df-watch-side', 'aria-label': hasPlaylist ? 'Playlist and comments' : 'Comments' })
  watchSide = side
  const layout = h('div', { class: 'df-watch-layout' }, mainCol, side)

  const screen = h('div', { class: 'df-player-screen' })
  mainCol.appendChild(h('div', { class: 'df-player' }, screen))

  movePlayerInto(screen)

  if (!movedPlayer) {
    playerWatcher?.disconnect()
    playerWatcher = new MutationObserver(() => movePlayerInto(screen))
    playerWatcher.observe(document.documentElement, { childList: true, subtree: true })
    playerTimeout = window.setTimeout(() => {
      stopWaitingForPlayer()
      console.warn('[Dumbify] player not found after 10s; selectors:', PLAYER_SELECTORS.join(', '))
      screen.appendChild(h('p', { class: 'df-play-label', text: 'This video isn’t available right now.' }))
    }, 10000)
  }

  const video = extractWatchData()
  setCrumbs(video.title || 'Watch')
  if (video.title) document.title = `${video.title} · Dumbify`

  const title = h('h1', { class: 'df-watch-title', text: video.title || 'Untitled' })
  if (video.live) title.appendChild(h('span', { class: 'df-live-badge', text: 'Live' }))

  const metaBar = h('div', { class: 'df-watch-meta-bar' })

  if (video.channel) {
    const channelId = video.channelId
    // An <a> only when it actually goes somewhere, so Cmd-click opens the channel in a
    // tab; plain text otherwise.
    const channel = channelId
      ? h('a', { class: 'df-watch-channel df-watch-channel--link' })
      : h('span', { class: 'df-watch-channel' })
    channel.append(avatar(video.channel), h('span', { class: 'df-watch-channel-name', text: video.channel }))
    if (channelId) linkTo(channel as HTMLAnchorElement, `/channel/${channelId}`)
    metaBar.appendChild(channel)
  }

  const parts: string[] = []
  if (video.views) {
    const num = parseInt(video.views.replace(/[^0-9]/g, ''), 10)
    parts.push(isNaN(num) ? video.views : `${num.toLocaleString(UI_LOCALE)} views`)
  }
  if (video.published) parts.push(formatPublished(video.published))
  if (parts.length) metaBar.appendChild(h('span', { class: 'df-watch-meta-item', text: parts.join(' · ') }))

  const actions = h('div', { class: 'df-watch-actions' })

  const likeBtn = h('button', { class: 'df-btn df-watch-action', type: 'button' })
  likeBtn.onclick = () => clickNativeLike(likeBtn)
  actions.appendChild(likeBtn)
  paintInitialLikeState(likeBtn)
  watchLikeState(likeBtn)

  const saveBtn = h('button', { class: 'df-btn df-watch-action', type: 'button', 'aria-haspopup': 'dialog' }, icon('bookmark'), 'Save')
  saveBtn.onclick = () => toggleSavePicker(saveBtn, video.id)
  actions.appendChild(saveBtn)

  const commentsBtn = h('button', { class: 'df-btn df-watch-action df-comments-btn', type: 'button', 'aria-expanded': 'false' })
  commentsBtnEl = commentsBtn
  commentsBtn.onclick = () => toggleComments()
  actions.appendChild(commentsBtn)
  updateCommentsToggle()

  metaBar.appendChild(actions)

  const descriptionText = (video.description ?? '').trim()
  const firstLine = descriptionText.split('\n').find((l) => l.trim()) ?? ''
  const description = h('details', { class: 'df-watch-description' },
    h('summary', null, icon('chevron'), 'Description',
      firstLine ? h('span', { class: 'df-summary-hint', text: `— ${firstLine}` }) : null),
    h('p', { class: 'df-watch-description-text', text: descriptionText || 'No description.' }),
  )

  mainCol.appendChild(h('div', { class: 'df-watch-info' }, title, metaBar, description))

  if (hasPlaylist) {
    const panel = h('div', { class: 'df-playlist-panel' })
    playlistPanel = panel
    side.appendChild(panel)
    renderPlaylistPanel()
    loadPlaylistSidebar(nav.playlistId!, video.id)
  }

  content.appendChild(layout)

  // The page is built before the settings have been read, so the "open automatically"
  // choices wait for them rather than reading the defaults. Split fills its column when
  // the page opens in it or is switched to it - not on every later change, which would
  // reopen comments the reader had just closed.
  let prevLayout: string | null = null
  const offAppearance = onAppearance((s) => {
    const first = prevLayout === null
    const becameSplit = s.watchLayout === 'split' && prevLayout !== 'split'
    prevLayout = s.watchLayout
    if (first) {
      if (s.autoDescription) description.open = true
      if (s.autoComments && !commentsOpen) toggleComments()
    }
    if (becameSplit && !commentsOpen && sideBySide()) toggleComments()
  })
  // Beside the video the comments have no switch (it would only empty the column), so a
  // window widened into split's range fills the column the same way.
  const wide = window.matchMedia('(min-width: 1100px)')
  const onWide = () => { if (sideBySide() && !commentsOpen) toggleComments() }
  wide.addEventListener('change', onWide)
  unsubWatchAppearance = () => {
    offAppearance()
    wide.removeEventListener('change', onWide)
  }
}

export const watchPageFeature: Feature = {
  mount(nav: NavigationState) {
    buildWatchPage(nav)
  },

  // YouTube moved to another video by itself. The page's scripts still describe the first
  // one, so only a load can show the new one.
  update(nav: NavigationState) {
    if (nav.videoId !== builtVideoId) location.reload()
  },

  unmount() {
    unsubWatchAppearance?.()
    unsubWatchAppearance = null
    resetComments()
    resetPlaylist()
    closeSavePicker()
    restorePlayer()
    watchSide = null
    content.replaceChildren()
  },
}
