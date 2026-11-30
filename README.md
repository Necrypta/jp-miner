# jp-miner

A no-build, static web app for mining Japanese words and sentences from visual novels and PDFs. It replaces mouse-over dictionary extensions such as Yomitan and Nazeka, and works in desktop browsers and on tablets.

- **VN Reader**: texthooker log fed by Textractor (clipboard polling or WebSocket), manual paste, a regex cleaner, and sample lines for testing.
- **PDF Ebook**: renders local PDFs with PDF.js and a tokenized, clickable text layer. A *Text view* option shows the page as reflowed text, which is easier to use on tablets and with vertical-text PDFs.
- **Unknown words and 1T sentences**: kuromoji.js tokenizes and lemmatizes each line on the client. Nouns, verbs, adjectives and adverbs are checked against your known words; particles, punctuation and proper nouns (`固有名詞`: names and places) are skipped. Unknown words are underlined. A sentence with exactly one unknown word (**1T**) is highlighted, and that word is emphasized.
- **Dictionary popup**: tap or click a word. On desktop you can also hover a word and press Shift, or hold Shift and move across words. Lookups use an offline IndexedDB dictionary first and fall back to Jisho online.
- **Mining**: *Send to Anki* goes through AnkiConnect with a duplicate check and fills your field mapping. *Queue CSV* adds the card to an offline queue that you download as a UTF-8 CSV for AnkiDroid or AnkiMobile.
- **Daily cap**: a live `X / 20 mined today` badge based on `added:1`. You can change the cap, and the badge greys out once you reach it.
- **Triage & Backlog**: edit or delete today's cards, and find suspended cards whose sentence is now 1T so you can unsuspend them in one click.

There are no build tools, Node.js or npm. The app is plain ES modules plus two CDN libraries (kuromoji.js 0.1.2 and pdfjs-dist 3.11.174).

```
index.html
css/styles.css
js/main.js         app state, settings, mode switching, VN texthooker
js/tokenizer.js    tokenizer API, known-word check, 1T detection, rendering
js/tokenizer-worker.js  runs kuromoji.js in a background Web Worker
js/dictionary.js   IndexedDB dictionary, Jisho fallback, popup
js/anki.js         AnkiConnect client, known-word sync, daily cap, CSV queue
js/pdf-reader.js   PDF.js reader with tokenized text layer
js/triage.js       post-session cleanup, 1T backlog unsuspender, CSV queue UI
```

---

## 1. Running it

### GitHub Pages
1. Push this repository to GitHub.
2. Go to **Settings → Pages → Build and deployment**, choose **Deploy from a branch**, then pick `main` and `/ (root)`.
3. After a minute the app is live at `https://<username>.github.io/<repo>/`. The `.nojekyll` file makes Pages serve the files as they are.

### Locally
ES modules don't load from `file://`, so use any static server:

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000>.

The first visit downloads the kuromoji dictionary (about 17 MB, from jsDelivr) in a background worker, so the page stays usable while it loads. After that the browser cache serves it.

---

## 2. AnkiConnect setup

1. In Anki, open **Tools → Add-ons → Get Add-ons…** and install code `2055492159` (AnkiConnect).
2. Open **Tools → Add-ons → AnkiConnect → Config** and allow the app's origin:

```json
{
    "apiKey": null,
    "apiLogPath": null,
    "ignoreOriginList": [],
    "webBindAddress": "127.0.0.1",
    "webBindPort": 8765,
    "webCorsOriginList": [
        "http://localhost",
        "http://localhost:8000",
        "https://<username>.github.io"
    ]
}
```

Replace `<username>` with your GitHub username. The origin is only scheme and host, with no repo path and no trailing slash. Restart Anki after you change the config.

3. In JP Miner, open **Settings → AnkiConnect** and press **Connect / Refresh**. Then choose:
   - **Target Export Deck**: where mined cards go. The daily counter and the triage view use it too.
   - **Known Words Source**: the target deck, all decks, or any one deck. By default, suspended cards don't count as known, which is what the 1T backlog relies on.
   - **Note Type**: its fields are loaded, and the three mapping dropdowns are matched automatically (`Front`/`Expression`/`Word`, `Back`/`Meaning`/`Glossary`, `Sentence`/`Context`). You can override them.
   - **Daily mining cap**: 20 by default.

Known words sync from Anki each time the app loads and are cached in `localStorage`, so the reader also works offline. Words you mine or queue are added to the known set straight away, so the 1T highlighting updates as you go.

### Reaching `http://127.0.0.1:8765` from `https://<username>.github.io`

- **Mixed content**: browsers treat `http://127.0.0.1` and `http://localhost` as trustworthy, so an HTTPS page may call them. This works in Chrome, Edge and Firefox. It doesn't extend to a LAN IP; see section 3.
- **Private / local network access (Chrome, Edge)**: when a public site calls a local address, Chromium may show a prompt such as *"<site> wants to look for and connect to any device on your local network"*. Choose **Allow**. If you dismissed it, open the padlock icon → **Site settings** → **Local network access** → **Allow**. Older Chromium versions send a preflight with `Access-Control-Request-Private-Network`, which current AnkiConnect answers. If requests still fail, update AnkiConnect.
- **Brave**: turn Shields off for the site. It blocks localhost requests.
- **Safari**: Safari blocks HTTP requests from HTTPS pages, localhost included. Use the local server option (`http://localhost:8000`) on macOS, or use the CSV queue.

To diagnose, open DevTools → Console and Network. Look at the request to `:8765`:
- A CORS error means the origin is missing from `webCorsOriginList`.
- `ERR_CONNECTION_REFUSED` means Anki isn't running.
- A blocked mixed-content or local-network message means you need the browser permission above.

---

## 3. Tablet over local Wi-Fi

AnkiConnect runs inside desktop Anki, so a tablet reaches it over your LAN.

1. In the AnkiConnect config, set `"webBindAddress": "0.0.0.0"` and restart Anki.
2. Find your PC's LAN IP. On Windows, run `ipconfig` and look for the IPv4 address, e.g. `192.168.1.20`.
3. Allow inbound TCP port **8765** in Windows Defender Firewall for private networks:

```powershell
New-NetFirewallRule -DisplayName "AnkiConnect" -Direction Inbound -Protocol TCP -LocalPort 8765 -Action Allow -Profile Private
```

4. On the tablet, open **Settings → AnkiConnect URL** and enter `http://192.168.1.20:8765`.

**Mixed content with LAN IPs:** an HTTPS page such as GitHub Pages can't call `http://192.168.x.x`. Pick one of these:
- **Recommended:** serve the app over plain HTTP on your PC with `python3 -m http.server 8000 --bind 0.0.0.0`. On the tablet, open `http://192.168.1.20:8000`, and add `"http://192.168.1.20:8000"` to `webCorsOriginList`.
- In Chrome for Android, open site settings for `<username>.github.io` → **Insecure content** → **Allow**. You may also need to allow local network access.
- Skip AnkiConnect on the tablet. Use **Queue CSV**, then **Triage → Download UTF-8 CSV**, and import the file in AnkiDroid or AnkiMobile.

The tablet keeps its own IndexedDB dictionary, so load the dictionary files on the tablet as well.

---

## 4. Dictionaries

Look up order: **local IndexedDB dictionary → online Jisho fallback**.

### Offline dictionary (recommended)
Open **Settings → Dictionary** and choose files, or drop them onto the box. It accepts:
- **Yomitan dictionary `.zip` files**, imported directly with no unzipping. For example, [Jitendex](https://jitendex.org/pages/downloads.html) (download the *Yomitan* version) or JMdict for Yomitan. The app reads `index.json` for the title and imports every `term_bank_*.json`. Tag, frequency and kanji banks are skipped. Jitendex's numbered senses, part-of-speech labels and gloss lists are kept; example sentences and cross-references are left out.
- **Unzipped Yomitan term banks**: select all the `term_bank_*.json` files at once.
- **JMdict JSON** in the [jmdict-simplified](https://github.com/scriptin/jmdict-simplified) format (`jmdict-eng-*.json`, with a top-level `words` array). The full file is over 100 MB; the `common` build is gentler on tablets.
- Simple JSON arrays of `{ term, reading, glossary }` objects.

Entries are stored in IndexedDB in this browser. Lookups stay instant and work offline after one import per device. Large dictionaries take a minute or two to import; a progress bar shows how far along it is. Importing the same dictionary twice is refused; use **Clear local dictionary** first to re-import. Zip import needs a browser with `DecompressionStream`: Chrome/Edge 80+, Firefox 113+ or Safari 16.4+.

### Online fallback
With no local match, the app queries `https://jisho.org/api/v1/search/words`. Jisho doesn't send CORS headers, so the app tries a direct request first and then goes through the **CORS proxy prefix** in settings. The default is `https://corsproxy.io/?url=`; `https://api.allorigins.win/raw?url=` also works. `{url}` placeholders are supported as well. The proxy sees the words you look up, so load a local dictionary if that matters to you. You can turn the fallback off in settings.

---

## 5. Texthooker (VN mode)

- **Clipboard polling** (Chrome / Edge only): enable Textractor's *Copy to Clipboard* extension, then tick **Clipboard polling**. The app reads the clipboard every ~400 ms (adjustable) and adds new Japanese text.
  - Browsers only allow `navigator.clipboard.readText()` while the page is **focused**. Chrome and Edge ask for clipboard permission once. If the game window has focus, lines are picked up once you switch back to the browser.
  - **Not available in Firefox.** Firefox only reads the clipboard right after a click or keypress, and shows a "Paste" confirmation menu at the mouse pointer for text copied from other apps. Polling would keep opening that menu, which blocks clicks and Shift lookups on the page, so the toggle is disabled there. If any browser starts prompting on every read, polling stops by itself.
- **Clipboard Inserter extension** (Firefox and Chrome, hands-free): install [Clipboard Inserter](https://addons.mozilla.org/firefox/addon/clipboard-inserter/) ([Chrome version](https://chromewebstore.google.com/search/clipboard%20inserter)) and use Textractor's *Copy to Clipboard*. Then click the extension's icon on the JP Miner tab to switch it on. The extension adds each copied line to the page, and JP Miner moves it into the VN log automatically. No toggle is needed. Keep the extension's default settings (insert a `p` element into `body`).
- **WebSocket** (fully hands-free, even while the game has focus): install a Textractor WebSocket extension such as `textractor_websocket`, which listens on `ws://localhost:6677`. Then tick **WebSocket**. Plain-text and JSON (`{ "sentence": … }`) messages are both accepted.
- **Manual**: paste into the box at the bottom and press **Add** or Ctrl+Enter.
- **Text cleaner** (toggle): removes speaker brackets `【…】`, stray line breaks, and consecutive duplicate lines. The individual rules are under **Settings → Texthooker**.
- **Load Sample Japanese Lines** is for checking tokenization, 1T highlighting and the popup without a game. It includes a duplicate line, a speaker name and a line break, so you can see the cleaner work.

---

## 6. PDF mode

Open a local `.pdf`. Pages render lazily, and the transparent text layer is tokenized so you can tap words. Tapping a word extracts the **full sentence**, even when it spans several PDF text runs or lines. **Text view** shows the extracted page text as reflowed, annotated text, which is better for small screens and vertical text. Scanned PDFs with no text layer need OCR first.

---

## 7. Triage & Backlog

- **Post-Session Cleanup**: fetches today's notes (`added:1`) in the target deck. You can edit the definition or sentence field (`updateNoteFields`) or delete a note (`deleteNotes`). If a save fails, close that note in Anki's Browse window and try again.
- **Smart 1T Backlog Unsuspender**: loads the deck's suspended cards (`is:suspended`), tokenizes their sentence field against your current known words, and lists the ones whose sentence is now 1T. Cards whose only unknown word is their own target come first. **Unsuspend** (`unsuspend`) moves them into reviews.
- **CSV Queue**: review and remove queued cards, then **Download UTF-8 CSV**. The file starts with Anki import headers (`#separator:Comma`, `#html:true`, `#columns:…`). Anki 2.1.55+ and AnkiDroid 2.16+ map the columns automatically: Word, Reading, Definition, Sentence, Date.

---

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| "Tokenizer failed" | jsDelivr is blocked, or a content blocker is interfering. Tap the pill to retry. |
| Browser says the page is slowing it down | Tokenization normally runs in a background Web Worker (`js/tokenizer-worker.js`), so the page stays responsive while the dictionary loads. Hover the *Tokenizer ready* pill: if it says *main thread*, workers are blocked (for example when opened from `file://`), so serve the app over HTTP. |
| Nothing underlined | Known words not synced yet, or the Target Word Field mapping is wrong. Check *Known words* in Settings. |
| Every word underlined | The Known Words Source deck is empty or the wrong field is mapped. |
| Anki "not reachable" | Anki isn't open, the origin is missing from `webCorsOriginList`, or a browser permission is needed (see section 2). |
| Duplicate error | The word is already in the target deck (AnkiConnect checks the note type's first field). |
| Popup shows no entries | Load a local dictionary, or check the CORS proxy setting. |

All settings, the CSV queue and the cached known words are stored in `localStorage`. The dictionary is stored in IndexedDB. Nothing leaves your device except AnkiConnect calls and the optional Jisho lookups.
