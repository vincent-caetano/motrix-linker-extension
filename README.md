# Motrix Linker

A Chromium extension (Chrome, Brave, Edge, Arc) that sends browser downloads to
[Motrix](https://github.com/agalwood/motrix) together with the request context
they need: **User-Agent, Referer, Cookie (including HttpOnly) and
Authorization**. Downloads behind a login, or protected by referer and cookie
checks, then work in Motrix the same way they did in the browser.

## How it talks to Motrix

The extension doesn't put these values in a deep link. Motrix's
`motrix://new-task` accepts only `uri` and rejects a link that carries any other
parameter (`cookie`, `referer`, `userAgent`, …), see Motrix's
`docs/app-links.md`. Instead the extension uses Motrix's local bridge, the same
one the `motrix` CLI uses:

1. **Pair once.** `POST http://127.0.0.1:<port>/mdxp/pair/request`. Motrix shows
   an approval prompt with a code; after you approve, the extension receives a
   token.
2. **Add downloads.** JSON-RPC `download/add` on `POST /mdxp` with
   `uris`, `saveDir`, `filename`, `headers[]`, `connections` and `proxy`. These
   are the same fields as the Advanced section of the New Task dialog.

The bridge port is found automatically (16802–16806). If Motrix picked another
port, it is listed in `bridge/endpoint.json` in Motrix's app data folder; enter
it under Advanced → Bridge port.

If the bridge can't be reached, an intercepted download simply **stays in the
browser**: nothing is lost. A link sent with Alt+click or the context menu falls
back to `motrix://new-task?uri=…`, which opens Motrix with the URL only.

## Ways to send something

- **Send all downloads to Motrix** (on by default): every download the browser
  starts goes to Motrix instead. The extension catches it right after the
  server answers, so it has the final URL after redirects and the real filename
  from `Content-Disposition`.
- **Pick a download button** (popup button, or `Alt+Shift+M`): click any link
  or button on the page. A link goes straight to Motrix. For a JavaScript
  button, the download it starts within 60 seconds is caught, even when
  "Send all downloads" is off.
- **Alt+click** any link.
- **Right-click** a link, video, audio or image → *Send link to Motrix* /
  *Send this file to Motrix*.

## Where the headers come from

| Header | Source |
| --- | --- |
| User-Agent | The exact header the browser sent for that request, or the browser's UA |
| Referer | The download's referrer, else the captured request header, else the page URL |
| Cookie | The captured request header, else `chrome.cookies` for the URL (HttpOnly included) |
| Authorization | The captured request header, when the browser sent one |

Headers are captured with `webRequest.onSendHeaders` (`extraHeaders`), held in
memory only, and limited to the last 400 requests.

## Install (unpacked)

1. `git clone https://github.com/vincent-caetano/motrix-linker-extension`
2. Open `chrome://extensions` (or `brave://extensions`), turn on **Developer mode**.
3. Click **Load unpacked** and pick the cloned folder.
4. Open Motrix, click the extension icon, set **Save to** (an absolute folder path
   on the Mac, e.g. `/Users/you/Downloads/motrix`), then click **Pair with
   Motrix** and approve the prompt in Motrix.

## Options

| Option | Meaning |
| --- | --- |
| Save to | Folder Motrix saves into (required by `download/add`) |
| Connections | Connections per download (1–128); empty = Motrix default |
| Proxy | `[http://][USER:PASSWORD@]HOST[:PORT]` |
| Bridge port | Empty = auto-detect |
| Skip types | Extensions to leave in the browser, e.g. `pdf, png` |
| Skip under (MB) | Leave small files in the browser |
| Keep the browser's filename | Send the server-provided filename; off = Motrix decides |

## Test

```sh
CHROME=/path/to/chromium node tests/e2e.mjs "$PWD"
```

Runs real Chromium with the extension against a mock Motrix bridge and a test
site: JS button with redirect, HttpOnly cookie, filename, Alt+click, pick mode,
intercept off, and fallback when the bridge is down.

## Limits

- Chromium only: Firefox lacks `downloads.onDeterminingFilename`.
- Blob, data and file downloads (generated in the page) stay in the browser,
  since Motrix can't fetch them.
- Motrix adds the task directly; it doesn't open the review dialog, because
  Motrix's dialog can't be prefilled with headers from outside.
