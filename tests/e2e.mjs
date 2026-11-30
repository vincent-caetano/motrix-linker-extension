// End-to-end test: a mock Motrix bridge (same contract as agalwood/motrix
// src/core/bridge/web-socket-bridge-server.ts), a test site, and real Chromium
// with the extension loaded, driven over CDP.
// Run: CHROME=/path/to/chromium node tests/e2e.mjs "$PWD" [popup.png]
// E2E: mock Motrix bridge (contract from agalwood/motrix web-socket-bridge-server.ts)
// + test site + real Chromium with the extension loaded.
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const EXT = process.argv[2]
const DBG = 9400 + Math.floor(Math.random() * 500)
const TOKEN = 'tok_' + Math.random().toString(36).slice(2)
const adds = []
let pairRequests = 0

const bridge = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => { 
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.method === 'POST' && req.url === '/mdxp/pair/request') {
      pairRequests++
      const b = JSON.parse(body)
      if (!b.clientName) return json(400, { error: { message: 'clientName is required' } })
      return json(200, { requestId: 'r1', userCode: 'ABCD-1234', expiresAt: Date.now() + 60000, interval: 1 })
    }
    if (req.method === 'POST' && req.url === '/mdxp/pair/poll') {
      return json(200, { status: 'approved', token: TOKEN })
    }
    if (req.method === 'POST' && req.url === '/mdxp') {
      if (req.headers.authorization !== `Bearer ${TOKEN}`)
        return json(401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } })

      const msg = JSON.parse(body)
      if (msg.method !== 'download/add') return json(404, { jsonrpc: '2.0', id: msg.id, error: { message: 'nope' } })
      const p = msg.params
      const allowed = ['kind', 'saveDir', 'uris', 'filename', 'headers', 'connections', 'proxy', 'idempotencyKey']
      const extra = Object.keys(p).filter((k) => !allowed.includes(k))
      if (p.kind !== 'url' || !p.saveDir || !p.uris?.length || extra.length)
        return json(400, { jsonrpc: '2.0', id: msg.id, error: { message: 'invalid params ' + extra } })
      adds.push(p)
      return json(200, { jsonrpc: '2.0', id: msg.id, result: { id: 't1', name: p.filename || 'file' } })
    }
    res.writeHead(404); res.end()
  })
})
await new Promise((r) => bridge.listen(16802, '127.0.0.1', r))

const siteHits = []
const site = http.createServer((req, res) => {
  siteHits.push({ url: req.url, cookie: req.headers.cookie })
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'session=SECRET123; HttpOnly; Path=/' })
    res.end(`<html><body>
      <a id="link" href="/files/game.zip?sig=abc">Direct link</a>
      <button id="btn" onclick="location.href='/dl?id=7'">Download</button>
    </body></html>`)
  } else if (req.url.startsWith('/dl')) {
    res.writeHead(302, { location: '/files/real.bin?token=xyz' }); res.end()
  } else if (req.url.startsWith('/files/')) {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="Naruto Storm 3.zip"',
      'content-length': 1000000,
    })
    res.end(Buffer.alloc(1000000))
  } else { res.writeHead(404); res.end() }
})
await new Promise((r) => site.listen(8099, '127.0.0.1', r))


import { spawn } from 'node:child_process'
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-'))
const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlxdl-'))
fs.mkdirSync(path.join(userDir, 'Default'), { recursive: true })
fs.writeFileSync(path.join(userDir, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: dlDir, prompt_for_download: false }, profile: { default_content_setting_values: { automatic_downloads: 1 } } }))
const chrome = spawn(process.env.CHROME, [
  '--headless=new', '--no-sandbox', `--user-data-dir=${userDir}`, '--remote-debugging-port=' + DBG + '',
  `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, 'about:blank'], { stdio: 'ignore', detached: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
process.on('exit', () => { try { process.kill(-chrome.pid, 'SIGKILL') } catch {} })
const ok = (cond, label) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) process.exitCode = 1 }
async function browserWs() { for (;;) { try { return (await (await fetch('http://127.0.0.1:' + DBG + '/json/version')).json()).webSocketDebuggerUrl } catch { await sleep(200) } } }
const ws = new WebSocket(await browserWs()); let n = 0; const pending = new Map()
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
await new Promise((r) => (ws.onopen = r))
const send = (method, params = {}, sessionId) => { const id = ++n; ws.send(JSON.stringify({ id, method, params, sessionId })); return new Promise((r) => pending.set(id, r)) }
async function attach(pred) {
  for (let i = 0; i < 60; i++) {
    const { result } = await send('Target.getTargets')
    const t = result.targetInfos.find(pred)
    if (t) { const r = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true }); return r.result.sessionId }
    await sleep(250)
  }
  throw new Error('target not found')
}
const evalIn = (sid) => async (expr) => { const m = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }, sid); if (m.result?.exceptionDetails) console.log('EXC', JSON.stringify(m.result.exceptionDetails).slice(0, 300)); return m.result?.result?.value }
const swSid = await attach((t) => t.type === 'service_worker' && t.url.endsWith('/background.js'))
const sw = { eval: evalIn(swSid) }; await sw.eval('1')
const setSettings = (patch) => sw.eval(`(async()=>{const {settings={}}=await chrome.storage.local.get('settings');await chrome.storage.local.set({settings:{...settings,...${JSON.stringify(patch)}}});return 1})()`)
await setSettings({ saveDir: '/Users/test/Downloads/motrix', intercept: true, connections: '8' })
await send('Target.createTarget', { url: 'http://127.0.0.1:8099/' })
await sleep(1500)
const pageSid = await attach((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1:8099'))
const page = { eval: evalIn(pageSid) }
const dlFiles = () => fs.readdirSync(dlDir).filter((f) => !f.endsWith('.crdownload'))
const waitAdds = async (n) => { for (let i = 0; i < 40 && adds.length < n; i++) await sleep(250) }

// 1. JS download button with redirect
await page.eval(`document.getElementById('btn').click()`)
await waitAdds(1)
const a1 = adds[0]
const h = Object.fromEntries((a1?.headers || []).map((x) => [x.name, x.value]))
ok(!!a1, 'button download reached Motrix')
ok(a1?.uris[0] === 'http://127.0.0.1:8099/files/real.bin?token=xyz', 'final URL after redirect sent')
ok(a1?.filename === 'Naruto Storm 3.zip', 'Content-Disposition filename sent')
ok(h.Cookie?.includes('session=SECRET123'), 'HttpOnly cookie sent')
ok(h.Referer === 'http://127.0.0.1:8099/', 'Referer sent')
ok(/Chrome/.test(h['User-Agent'] || ''), 'User-Agent sent')
ok(a1?.connections === 8 && a1?.saveDir === '/Users/test/Downloads/motrix', 'connections + saveDir')
ok(pairRequests === 1, 'paired once automatically')
await sleep(1000)
ok(dlFiles().length === 0, 'browser copy cancelled')

// 2. Alt+click link
await page.eval(`document.getElementById('link').dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,altKey:true,button:0}))`)
await waitAdds(2)
ok(adds[1]?.uris[0] === 'http://127.0.0.1:8099/files/game.zip?sig=abc', 'Alt+click link sent')

// 3. intercept off + pick mode
await setSettings({ intercept: false })
const extId = await sw.eval('chrome.runtime.id')
await send('Target.createTarget', { url: `chrome-extension://${extId}/popup/popup.html` })
await sleep(800)
const popSid = await attach((t) => t.url.endsWith('/popup/popup.html'))
await evalIn(popSid)(`chrome.runtime.sendMessage({type:'armCapture'})`)
await sw.eval(`(async()=>{const [t]=await chrome.tabs.query({url:'http://127.0.0.1:8099/*'});await chrome.tabs.sendMessage(t.id,{type:'pick'});return 1})()`)
await page.eval(`document.getElementById('btn').click()`)
await waitAdds(3)
ok(adds.length === 3, 'pick mode caught button download with intercept off')

// 4. intercept off, no pick
await page.eval(`document.getElementById('btn').click()`)
await sleep(2500)
ok(adds.length === 3 && dlFiles().length === 1, 'intercept off leaves download in browser')

// 5. bridge unreachable -> browser keeps it
await setSettings({ intercept: true, port: '1' })
await page.eval(`document.getElementById('btn').click()`)
await sleep(4000)
ok(adds.length === 3 && dlFiles().length === 2, 'bridge down -> browser download continues')

await setSettings({ port: '' })
await send('Emulation.setDeviceMetricsOverride', { width: 364, height: 640, deviceScaleFactor: 2, mobile: false }, popSid)
await send('Page.reload', {}, popSid); await sleep(1200)
await evalIn(popSid)(`document.querySelector('details').open=true`)
const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, popSid)
if (process.argv[3]) fs.writeFileSync(process.argv[3], Buffer.from(shot.result.data, 'base64'))
ws.close(); process.kill(-chrome.pid, 'SIGKILL'); bridge.close(); site.close()
