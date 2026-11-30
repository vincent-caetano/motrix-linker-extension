// Motrix Linker — background service worker.
//
// How it talks to Motrix: Motrix v2 runs a local "bridge" (the same one the
// `motrix` CLI uses). A client pairs once through device-code pairing
// (POST /mdxp/pair/request, then /mdxp/pair/poll while you approve it in
// Motrix), gets a bearer token, then calls JSON-RPC `download/add` on
// POST /mdxp. That call takes request headers, which is what makes downloads
// that need User-Agent / Referer / Cookie / Authorization work.
// The motrix://new-task deep link only accepts `uri` (Motrix rejects any other
// parameter), so it is used only as a last-resort fallback.

const CANDIDATE_PORTS = [16802, 16803, 16804, 16805, 16806]
const CLIENT_NAME = 'Motrix Linker (browser extension)'
const CLIENT_VERSION = chrome.runtime.getManifest().version
const PICK_WINDOW_MS = 60_000
const MAX_CAPTURED = 400

const DEFAULT_SETTINGS = {
  intercept: true, // send every browser download to Motrix
  altClick: true, // Alt+click a link sends it to Motrix
  saveDir: '', // required by Motrix's download/add
  connections: '', // '' = Motrix default
  proxy: '',
  port: '', // '' = auto-detect 16802–16806
  sendFilename: true, // pass the browser's filename (from Content-Disposition)
  minSizeMB: 0, // skip smaller downloads (0 = send everything)
  skipExtensions: '', // comma list, e.g. "pdf,png"
}

// ── settings & state ───────────────────────────────────────────────────────

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings')
  return { ...DEFAULT_SETTINGS, ...(settings || {}) }
}

async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch }
  await chrome.storage.local.set({ settings: next })
  await refreshBadge()
  return next
}

async function getAuth() {
  const { token = '', deviceId = '', bridgePort = 0 } =
    await chrome.storage.local.get(['token', 'deviceId', 'bridgePort'])
  return { token, deviceId, bridgePort }
}

let pickArmedUntil = 0

async function refreshBadge() {
  const s = await getSettings()
  if (Date.now() < pickArmedUntil) {
    await chrome.action.setBadgeText({ text: 'PICK' })
    await chrome.action.setBadgeBackgroundColor({ color: '#2f6bff' })
  } else if (!s.intercept) {
    await chrome.action.setBadgeText({ text: 'OFF' })
    await chrome.action.setBadgeBackgroundColor({ color: '#666666' })
  } else {
    await chrome.action.setBadgeText({ text: '' })
  }
}

function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message: String(message).slice(0, 300),
  })
}

// ── bridge transport ───────────────────────────────────────────────────────

async function httpPost(port, path, body, token, timeoutMs = 10_000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const headers = { 'content-type': 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
      credentials: 'omit',
    })
    let json = null
    try {
      json = await res.json()
    } catch {}
    return { status: res.status, json }
  } finally {
    clearTimeout(timer)
  }
}

// An unauthenticated POST /mdxp answers 401 with a JSON-RPC error: that is
// Motrix's bridge. Anything else on the port is not.
async function probe(port) {
  try {
    const r = await httpPost(port, '/mdxp', {}, '', 1500)
    return r.status === 401 && r.json && r.json.jsonrpc === '2.0'
  } catch {
    return false
  }
}

async function findBridge() {
  const s = await getSettings()
  if (s.port) {
    const p = Number(s.port)
    if (await probe(p)) return p
    throw new Error(`Motrix bridge not found on port ${p}. Is Motrix running?`)
  }
  const { bridgePort } = await getAuth()
  const ports = bridgePort
    ? [bridgePort, ...CANDIDATE_PORTS.filter((p) => p !== bridgePort)]
    : CANDIDATE_PORTS
  for (const p of ports) {
    if (await probe(p)) {
      if (p !== bridgePort) await chrome.storage.local.set({ bridgePort: p })
      return p
    }
  }
  throw new Error(
    'Motrix bridge not found on ports 16802–16806. Open Motrix, or set the port from bridge/endpoint.json in the extension settings.'
  )
}

// ── device-code pairing ────────────────────────────────────────────────────

let pairing = null

function pair() {
  if (!pairing) pairing = doPair().finally(() => (pairing = null))
  return pairing
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function setPairingState(state) {
  await chrome.storage.session.set({ pairing: state })
}

async function doPair() {
  const port = await findBridge()
  let { deviceId } = await getAuth()
  if (!deviceId) {
    deviceId = crypto.randomUUID()
    await chrome.storage.local.set({ deviceId })
  }
  const { status, json: req } = await httpPost(port, '/mdxp/pair/request', {
    clientName: CLIENT_NAME,
    clientVersion: CLIENT_VERSION,
    deviceId,
  })
  if (status !== 200 || !req?.requestId) {
    const msg = req?.error?.message || `HTTP ${status}`
    throw new Error(`Pairing request failed: ${msg}`)
  }

  await setPairingState({ userCode: req.userCode, expiresAt: req.expiresAt })
  notify('Approve in Motrix', `Motrix is asking to pair "Motrix Linker". Code: ${req.userCode}`)

  try {
    const intervalMs = Math.max(1, req.interval || 2) * 1000
    while (Date.now() < req.expiresAt) {
      await sleep(intervalMs)
      // Touching chrome.storage keeps the service worker alive while we poll.
      await setPairingState({ userCode: req.userCode, expiresAt: req.expiresAt })
      const { json: poll } = await httpPost(port, '/mdxp/pair/poll', {
        requestId: req.requestId,
      })
      if (poll?.status === 'approved' && poll.token) {
        await chrome.storage.local.set({ token: poll.token, bridgePort: port })
        notify('Paired with Motrix', 'Downloads will now go to Motrix.')
        return poll.token
      }
      if (poll?.status === 'denied') throw new Error('Pairing was denied in Motrix.')
      if (poll?.status === 'expired') break
    }
    throw new Error('Pairing expired before it was approved in Motrix.')
  } finally {
    await chrome.storage.session.remove('pairing')
  }
}

async function rpc(method, params) {
  const port = await findBridge()
  let { token } = await getAuth()
  if (!token) token = await pair()
  const body = { jsonrpc: '2.0', id: Date.now(), method, params }
  let res = await httpPost(port, '/mdxp', body, token)
  if (res.status === 401 || res.status === 403) {
    // Token revoked in Motrix, or Motrix was reset: pair again once.
    await chrome.storage.local.remove('token')
    token = await pair()
    res = await httpPost(port, '/mdxp', body, token)
  }
  if (!res.json) throw new Error(`Motrix bridge returned HTTP ${res.status}`)
  if (res.json.error) {
    const e = res.json.error
    const detail = e.data ? ` (${JSON.stringify(e.data).slice(0, 200)})` : ''
    throw new Error((e.message || 'Motrix error') + detail)
  }
  return res.json.result
}

// ── request header capture ─────────────────────────────────────────────────
// Remember the exact headers the browser sent for recent requests, so a
// download gets the same Authorization / Cookie / Referer / User-Agent.
// "extraHeaders" is needed to see Cookie and Referer in Chrome.

const captured = new Map()

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (!/^https?:/i.test(details.url)) return
    const h = {}
    for (const { name, value } of details.requestHeaders || []) {
      if (value !== undefined) h[name.toLowerCase()] = value
    }
    captured.delete(details.url)
    captured.set(details.url, { headers: h, tabId: details.tabId, ts: Date.now() })
    if (captured.size > MAX_CAPTURED) captured.delete(captured.keys().next().value)
  },
  {
    urls: ['<all_urls>'],
    types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'object', 'other'],
  },
  ['requestHeaders', 'extraHeaders']
)

async function cookieHeaderFor(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url })
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ')
  } catch {
    return ''
  }
}

async function buildHeaders({ url, altUrls = [], referer }) {
  let cap = null
  for (const u of [url, ...altUrls]) {
    if (u && captured.has(u)) {
      cap = captured.get(u).headers
      break
    }
  }
  cap = cap || {}
  const cookie = cap.cookie || (await cookieHeaderFor(url))
  const list = [
    { name: 'User-Agent', value: cap['user-agent'] || navigator.userAgent },
  ]
  const ref = referer || cap.referer
  if (ref) list.push({ name: 'Referer', value: ref })
  if (cookie) list.push({ name: 'Cookie', value: cookie })
  if (cap.authorization) list.push({ name: 'Authorization', value: cap.authorization })
  return list
}

// ── send to Motrix ─────────────────────────────────────────────────────────

function basename(p) {
  return (p || '').split(/[\\/]/).pop() || ''
}

async function addToMotrix({ url, altUrls, referer, filename }) {
  const s = await getSettings()
  if (!s.saveDir.trim()) {
    throw new Error('Set a save folder in the Motrix Linker popup first.')
  }
  const params = {
    kind: 'url',
    saveDir: s.saveDir.trim(),
    uris: [url],
    headers: await buildHeaders({ url, altUrls, referer }),
    idempotencyKey: crypto.randomUUID(),
  }
  if (filename && s.sendFilename) params.filename = filename
  const conns = Number(s.connections)
  if (Number.isInteger(conns) && conns >= 1 && conns <= 128) params.connections = conns
  if (s.proxy.trim()) params.proxy = s.proxy.trim()
  return rpc('download/add', params)
}

function deepLinkFor(url) {
  return `motrix://new-task?uri=${encodeURIComponent(url)}`
}

async function openDeepLinkInTab(tabId, url) {
  const link = deepLinkFor(url)
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'openDeepLink', link })
  } catch {
    chrome.tabs.create({ url: link })
  }
}

// Links from the page: Alt+click, pick mode, context menu.
async function sendLink(url, referer, tabId) {
  try {
    const task = await addToMotrix({ url, referer })
    notify('Sent to Motrix', task?.name || basename(new URL(url).pathname) || url)
    return { ok: true }
  } catch (err) {
    notify('Motrix bridge failed', `${err.message}\nOpened the Motrix dialog with the URL only.`)
    if (tabId !== undefined) await openDeepLinkInTab(tabId, url)
    return { ok: false, error: err.message }
  }
}

// ── download interception ──────────────────────────────────────────────────
// onDeterminingFilename holds the download until we call suggest(). If Motrix
// takes it we cancel the browser copy; if Motrix fails the browser download
// simply continues, so nothing is lost.

function extOf(name) {
  const m = /\.([a-z0-9]{1,10})$/i.exec(name || '')
  return m ? m[1].toLowerCase() : ''
}

async function shouldIntercept(item) {
  if (item.byExtensionId === chrome.runtime.id) return false
  const url = item.finalUrl || item.url
  if (!/^(https?|ftp):/i.test(url)) return false // blob:, data:, file: stay in the browser

  const armed = Date.now() < pickArmedUntil
  const s = await getSettings()
  if (!s.intercept && !armed) return false

  if (!armed) {
    const size = item.totalBytes > 0 ? item.totalBytes : item.fileSize
    if (s.minSizeMB > 0 && size > 0 && size < s.minSizeMB * 1024 * 1024) return false
    const skip = s.skipExtensions
      .split(',')
      .map((x) => x.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean)
    if (skip.length && skip.includes(extOf(item.filename))) return false
  }
  if (armed) {
    pickArmedUntil = 0
    refreshBadge()
  }
  return true
}

async function handleDownload(item) {
  const url = item.finalUrl || item.url
  try {
    const task = await addToMotrix({
      url,
      altUrls: [item.url],
      referer: item.referrer || undefined,
      filename: basename(item.filename),
    })
    try {
      await chrome.downloads.cancel(item.id)
      await chrome.downloads.erase({ id: item.id })
    } catch {}
    notify('Sent to Motrix', task?.name || basename(item.filename) || url)
    return true
  } catch (err) {
    notify('Kept in browser', `Motrix did not take this download: ${err.message}`)
    return false
  }
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  shouldIntercept(item)
    .then((yes) => (yes ? handleDownload(item) : false))
    .then((sent) => {
      if (!sent) suggest()
    })
    .catch(() => suggest())
  return true // we answer asynchronously
})

// ── pick mode ──────────────────────────────────────────────────────────────

function armCapture() {
  // Armed from the moment pick mode starts, so a fast server can't start the
  // download before the click reaches us.
  pickArmedUntil = Date.now() + PICK_WINDOW_MS
  refreshBadge()
  setTimeout(refreshBadge, PICK_WINDOW_MS + 100)
}

async function startPick(tabId) {
  armCapture()
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'pick' })
  } catch {
    // Page was open before the extension loaded: inject the content script.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })
    await chrome.tabs.sendMessage(tabId, { type: 'pick' })
  }
}

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab?.id
}

// ── context menus & commands ───────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'send-link',
      title: 'Send link to Motrix',
      contexts: ['link'],
    })
    chrome.contextMenus.create({
      id: 'send-media',
      title: 'Send this file to Motrix',
      contexts: ['video', 'audio', 'image'],
    })
  })
  refreshBadge()
})

chrome.runtime.onStartup.addListener(refreshBadge)

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const url = info.menuItemId === 'send-link' ? info.linkUrl : info.srcUrl
  if (!url || !/^(https?|ftp):/i.test(url)) {
    notify('Cannot send', 'Only http, https and ftp addresses can go to Motrix.')
    return
  }
  sendLink(url, info.frameUrl || info.pageUrl || tab?.url, tab?.id)
})

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'pick-download') return
  const tabId = await activeTabId()
  if (tabId !== undefined) startPick(tabId).catch(() => {})
})

// ── messages from popup and content script ─────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const reply = (p) => {
    p.then(sendResponse, (err) => sendResponse({ ok: false, error: err.message }))
    return true
  }
  switch (msg?.type) {
    case 'getState':
      return reply(
        (async () => {
          const [settings, auth, session] = await Promise.all([
            getSettings(),
            getAuth(),
            chrome.storage.session.get('pairing'),
          ])
          return {
            ok: true,
            settings,
            paired: !!auth.token,
            port: auth.bridgePort || null,
            pairing: session.pairing || null,
          }
        })()
      )
    case 'saveSettings':
      return reply(saveSettings(msg.patch).then((settings) => ({ ok: true, settings })))
    case 'testBridge':
      return reply(findBridge().then((port) => ({ ok: true, port })))
    case 'pair':
      pair().catch((err) => notify('Pairing failed', err.message))
      sendResponse({ ok: true })
      return false
    case 'unpair':
      return reply(chrome.storage.local.remove('token').then(() => ({ ok: true })))
    case 'startPick':
      return reply(
        (async () => {
          const tabId = await activeTabId()
          if (tabId === undefined) throw new Error('No active tab')
          await startPick(tabId)
          return { ok: true }
        })()
      )
    case 'armCapture':
      armCapture()
      sendResponse({ ok: true })
      return false
    case 'cancelPick':
      pickArmedUntil = 0
      refreshBadge()
      sendResponse({ ok: true })
      return false
    case 'sendLink':
      if (msg.fromPick) {
        pickArmedUntil = 0
        refreshBadge()
      }
      return reply(sendLink(msg.url, msg.referer, sender.tab?.id))
    default:
      return false
  }
})
