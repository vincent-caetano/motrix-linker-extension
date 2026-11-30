const $ = (id) => document.getElementById(id)
const send = (msg) => chrome.runtime.sendMessage(msg)

const TEXT_FIELDS = ['saveDir', 'connections', 'proxy', 'port', 'skipExtensions', 'minSizeMB']
const CHECKS = ['intercept', 'sendFilename', 'altClick']

function say(text, bad = false) {
  $('msg').textContent = text
  $('msg').className = bad ? 'hint bad' : 'hint'
}

function render(state) {
  const { settings, paired, pairing } = state
  for (const k of TEXT_FIELDS) {
    if (document.activeElement !== $(k)) $(k).value = settings[k] ?? ''
  }
  for (const k of CHECKS) $(k).checked = !!settings[k]

  const status = $('status')
  if (pairing) {
    status.textContent = 'Waiting for approval'
    status.className = 'pill'
  } else if (paired) {
    status.textContent = 'Paired'
    status.className = 'pill ok'
  } else {
    status.textContent = 'Not paired'
    status.className = 'pill bad'
  }

  $('pairBox').hidden = paired && !pairing
  if (pairing) {
    $('pairText').textContent = 'Approve "Motrix Linker" in Motrix. Check that the code matches:'
    $('pairCode').hidden = false
    $('pairCode').textContent = pairing.userCode
    $('pairBtn').hidden = true
  } else {
    $('pairText').textContent = 'Not paired with Motrix yet. Open Motrix, then pair once.'
    $('pairCode').hidden = true
    $('pairBtn').hidden = false
  }

  if (!settings.saveDir) say('Set "Save to" first: Motrix needs a folder for each download.', true)
}

async function refresh() {
  const state = await send({ type: 'getState' })
  if (state?.ok) render(state)
}

async function save(patch) {
  const r = await send({ type: 'saveSettings', patch })
  if (r?.ok) {
    say('Saved')
    render({ ...(await send({ type: 'getState' })) })
  }
}

for (const k of TEXT_FIELDS) {
  $(k).addEventListener('change', () => {
    const v = $(k).value.trim()
    save({ [k]: k === 'minSizeMB' ? Number(v) || 0 : v })
  })
}
for (const k of CHECKS) {
  $(k).addEventListener('change', () => save({ [k]: $(k).checked }))
}

$('pairBtn').addEventListener('click', async () => {
  say('Asking Motrix…')
  await send({ type: 'pair' })
  setTimeout(refresh, 700)
})

$('unpairBtn').addEventListener('click', async () => {
  await send({ type: 'unpair' })
  say('Pairing forgotten. Pair again to send downloads.')
  refresh()
})

$('testBtn').addEventListener('click', async () => {
  say('Looking for Motrix…')
  const r = await send({ type: 'testBridge' })
  if (r?.ok) say(`Motrix found on port ${r.port}.`)
  else say(r?.error || 'Motrix not found', true)
})

$('pickBtn').addEventListener('click', async () => {
  const r = await send({ type: 'startPick' })
  if (r?.ok) window.close()
  else say(r?.error || 'Cannot pick on this page', true)
})

chrome.storage.onChanged.addListener(refresh)
refresh()
