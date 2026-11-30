// Motrix Linker — content script: Alt+click, pick mode, deep-link fallback.
;(() => {
  if (window.__motrixLinkerLoaded) return
  window.__motrixLinkerLoaded = true

  let altClick = true
  chrome.storage.local.get('settings').then(({ settings }) => {
    if (settings && settings.altClick === false) altClick = false
  })
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.settings) altClick = changes.settings.newValue?.altClick !== false
  })

  function linkUrl(el) {
    const a = el && el.closest && el.closest('a[href]')
    if (!a) return null
    const href = a.href
    if (!/^(https?|ftp):/i.test(href)) return null
    // Same-page anchors are UI, not files.
    const u = new URL(href)
    if (u.hash && u.origin + u.pathname + u.search === location.origin + location.pathname + location.search) {
      return null
    }
    return href
  }

  function send(url, fromPick = false) {
    chrome.runtime.sendMessage({ type: 'sendLink', url, referer: location.href, fromPick })
  }

  // ── Alt+click a link ──────────────────────────────────────────────────────
  window.addEventListener(
    'click',
    (e) => {
      if (picking || !altClick || !e.altKey || e.button !== 0) return
      const url = linkUrl(e.target)
      if (!url) return
      e.preventDefault()
      e.stopImmediatePropagation()
      send(url)
    },
    true
  )

  // ── pick mode ─────────────────────────────────────────────────────────────
  let picking = false
  let banner = null
  let hoverBox = null

  function ui() {
    banner = document.createElement('div')
    banner.textContent = 'Motrix Linker: click the download link or button. Esc cancels.'
    Object.assign(banner.style, {
      position: 'fixed', top: '12px', left: '50%', transform: 'translateX(-50%)',
      zIndex: 2147483647, background: '#111', color: '#fff', padding: '10px 16px',
      borderRadius: '10px', font: '500 13px/1.3 -apple-system, system-ui, sans-serif',
      boxShadow: '0 6px 24px rgba(0,0,0,.35)', border: '1px solid #2f6bff', pointerEvents: 'none',
    })
    hoverBox = document.createElement('div')
    Object.assign(hoverBox.style, {
      position: 'fixed', zIndex: 2147483646, pointerEvents: 'none', display: 'none',
      outline: '2px solid #2f6bff', background: 'rgba(47,107,255,.12)', borderRadius: '4px',
    })
    document.documentElement.append(banner, hoverBox)
  }

  function clickable(el) {
    return el && el.closest && el.closest('a[href], button, [role="button"], input[type="submit"], input[type="button"], [onclick]')
  }

  function onMove(e) {
    const el = clickable(e.target) || e.target
    const r = el.getBoundingClientRect()
    Object.assign(hoverBox.style, {
      display: 'block', left: r.left - 2 + 'px', top: r.top - 2 + 'px',
      width: r.width + 4 + 'px', height: r.height + 4 + 'px',
    })
  }

  function onClick(e) {
    if (e.button !== 0) return
    const url = linkUrl(e.target)
    stopPick(false)
    if (url) {
      // A real link: send its address straight to Motrix.
      e.preventDefault()
      e.stopImmediatePropagation()
      send(url, true)
    } else {
      // A JS button: let the click happen and catch the download it starts.
      chrome.runtime.sendMessage({ type: 'armCapture' })
    }
  }

  function onKey(e) {
    if (e.key === 'Escape') stopPick(true)
  }

  function startPick() {
    if (picking) return
    picking = true
    ui()
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('click', onClick, true)
    window.addEventListener('keydown', onKey, true)
  }

  function stopPick(cancelled) {
    picking = false
    window.removeEventListener('mousemove', onMove, true)
    window.removeEventListener('click', onClick, true)
    window.removeEventListener('keydown', onKey, true)
    banner?.remove()
    hoverBox?.remove()
    banner = hoverBox = null
    if (cancelled) chrome.runtime.sendMessage({ type: 'cancelPick' })
  }

  // ── messages ──────────────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'pick') {
      startPick()
      sendResponse({ ok: true })
    } else if (msg?.type === 'openDeepLink') {
      // Last-resort fallback: Motrix's dialog with the URL only.
      const a = document.createElement('a')
      a.href = msg.link
      a.style.display = 'none'
      document.documentElement.appendChild(a)
      a.click()
      a.remove()
      sendResponse({ ok: true })
    }
  })
})()
