# jp-miner

A no-build, static web app for mining Japanese words and sentences from visual novels, PDFs and EPUBs. It has a mouse-over dictionary (like Yomitan and Nazeka), and works in desktop browsers and on tablets.

- **VN Reader**: texthooker log fed by Textractor (clipboard polling or WebSocket), manual paste, a regex cleaner, and sample lines for testing.
- **E-books**: opens local PDFs and EPUBs. PDFs render with PDF.js and a tokenized, clickable text layer; a *Text view* option shows the page as reflowed text, which is easier to use on small tablets. EPUBs show one section at a time with the book's furigana kept. Vertical (tategaki) books work in both formats: tapping, Shift+hover and drag-selection follow the columns.
- **Unknown words and 1T sentences**: kuromoji.js tokenizes and lemmatizes each line on the client. Nouns, verbs, adjectives and adverbs are checked against your known words; particles, punctuation and proper nouns (`固有名詞`: names and places) are skipped. Unknown words are underlined. 1T and 2T are judged **per clause**: the sentence is split at commas (、，,；：). A clause with exactly one unknown word (**1T**) is highlighted blue and that word is emphasized; a clause with two unknown words (**2T**) is highlighted green, with both words underlined in green. Cards still get the **whole sentence**. A clause needs at least one known word besides its unknown ones to count, so a line that is only the word itself (e.g. 「女々しい」) gets no highlight. In vertical text the underline is drawn on the left, so furigana on the right stays readable. See [§5](#5-how-words-are-recognised) for the colours and the clause rules.
- **Dictionary popup**: tap or click a word. On desktop you can also hover a word and press Shift, or hold Shift and move across words. Lookups use an offline IndexedDB dictionary first and fall back to Jisho online. Tick any number of definitions to put on the card.
- **Phrases**: expressions, idioms and proverbs from your dictionary (e.g. 過ぎたるは猶及ばざるが如し) are treated as one word. Clicking a word also offers the longest dictionary entry starting there. Select any text to look it up, and use **Save as phrase** to make it one unit from then on.
- **Mining**: *Send to Anki* goes through AnkiConnect with a duplicate check and fills your field mapping. *Queue CSV* adds the card to an offline queue that you download as a UTF-8 CSV for AnkiDroid or AnkiMobile.
- **Display**: font size, line height, **Theme** (System, Light or Dark) and **Japanese font** (Gothic, Mincho, rounded, UD textbook style, or any installed font by name) under **Settings → Display**. Fonts come from your device, so a style your device lacks falls back to Gothic.
- **Highlight strength**: under **Settings → Display**, a slider from 50% to 400% makes the 1T/2T backgrounds and the 1T word's background stronger or weaker, e.g. if they're hard to see in dark mode.
- **Keyboard shortcuts**: configurable under **Settings → Keyboard shortcuts** (see §6).
- **Backup & sync**: export your settings, marks, known words, phrases, CSV queue and e-book positions to a file, and import it on another device, merging or replacing (see §3).
- **Daily cap with 1T and 2T limits**: a live `1T 5/14 · 2T 2/6` badge based on `added:1`. Part of the cap is set aside for 2T sentences (two cards from one sentence); the badge greys out once you reach the cap.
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
js/backup.js       Backup & restore of browser data (export/import JSON)
js/pdf-reader.js   E-books view: PDF.js reader with tokenized text layer
js/pdf-text.js     PDF ActualText / furigana clean-up
js/epub-reader.js  EPUB reader (sanitized sections, ruby, vertical text)
js/zip.js          small ZIP reader (dictionaries, EPUBs)
js/triage.js       post-session cleanup, 1T backlog unsuspender, CSV queue UI
```

---

## 1. Running it

### GitHub Pages
The web app is live at `https://necrypta.github.io/jp-miner/`. The `.nojekyll` file makes Pages serve the files as they are.

### Locally
ES modules don't load from `file://`, so use any static server:

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000>.

The first visit downloads the kuromoji dictionary (about 17 MB, from jsDelivr) in a background worker, so the page stays usable while it loads. After that the browser cache serves it.

---

## 2. AnkiConnect setup

1. In Anki, open **Tools → Add-ons → Get Add-ons…** and install code `2055492159` (AnkiConnect). Restart Anki.
2. Keep Anki open. In JP Miner, open **Settings → AnkiConnect** and press **Connect / Refresh**. Anki shows *"A website wants to access to Anki"*: click **Yes**. AnkiConnect then adds the site to its `webCorsOriginList`, and you won't be asked again.

   If you'd rather configure it by hand, or your AnkiConnect is too old to ask, open **Tools → Add-ons → AnkiConnect → Config** and add the site's origin. **Settings → AnkiConnect → Can't connect?** shows the exact line to copy. Then restart Anki:

```json
{
    "apiKey": null,
    "ignoreOriginList": [],
    "webBindAddress": "127.0.0.1",
    "webBindPort": 8765,
    "webCorsOriginList": [
        "http://localhost",
        "https://necrypta.github.io"
    ]
}
```

   The origin is only scheme and host, with no repo path and no trailing slash. If you clicked **No** with "Ignore further requests" ticked, remove the site from `ignoreOriginList`. If you set an `apiKey`, enter the same key in **Settings → AnkiConnect → API key**.

3. In JP Miner, open **Settings → AnkiConnect** and press **Connect / Refresh**. Then choose:
   - **Target Export Deck**: where mined cards go. The daily counter and the triage view use it too.
   - **Known Words Source**: tick any combination of decks, even ones in different deck groups (for example `JLPT::N5`, `Core::N4` and your mining deck), or **All decks**. Subdecks are included. Each deck can use its own note type: the word field is found per note (the mapped Target Word Field, then fields named like `Expression`/`Word`/`Vocab`, then the first field). After syncing, the status line shows how many words each deck contributed. By default, suspended cards don't count as known, which is what the 1T backlog relies on.
   - **Note Type**: its fields are loaded, and the three mapping dropdowns are matched automatically (`Front`/`Expression`/`Word`, `Back`/`Meaning`/`Glossary`, `Sentence`/`Context`). You can override them.
   - **Daily mining cap**: 20 by default.
   - **2T limit**: how many of those cards may come from 2T sentences, in cards (6 by default, i.e. 3 sentences). It is always even. The 1T limit is the rest of the cap (14 by default).

How cards are counted: a card whose sentence clause has no other card today counts as **1T**. When a second card is mined from the same clause, both count as **2T**. Cards from different clauses of one sentence (e.g. two 1T clauses) each count as 1T, even though both carry the whole sentence. The clause is found from the bolded word in the card's sentence (the occurrence you clicked), so this also works for cards added earlier today. So mining just one word of a green 2T sentence (treating it as 1T) never uses up the 2T limit. Under the buttons the popup says how the card will count, and the Send button shows "1T limit reached" or "2T limit reached" when that limit is full (you can still send). If the 1T limit is full but the 2T limit still has room for a pair, the first word of a 2T sentence can still be mined as the start of a pair. Counting reads today's notes' Context Sentence Field, so map it in Settings for the split to work. If you edit a card's sentence so the word is no longer bolded, the card is counted against the whole sentence.

Known words sync from Anki each time the app loads and are cached in `localStorage`, so the reader also works offline. Words you mine or queue are added to the known set straight away, so the 1T highlighting updates as you go.

### Reaching `http://127.0.0.1:8765` from `https://necrypta.github.io`

- **Mixed content**: browsers treat `http://127.0.0.1` and `http://localhost` as trustworthy, so an HTTPS page may call them. This works in Chrome, Edge and Firefox. It doesn't extend to a LAN IP; see section 3.
- **Private / local network access (Chrome, Edge)**: when a public site calls a local address, Chromium may show a prompt such as *"<site> wants to look for and connect to any device on your local network"*. Choose **Allow**. If you dismissed it, open the padlock icon → **Site settings** → **Local network access** → **Allow**. Older Chromium versions send a preflight with `Access-Control-Request-Private-Network`, which current AnkiConnect answers. If requests still fail, update AnkiConnect.
- **Brave**: turn Shields off for the site. It blocks localhost requests.
- **Safari**: Safari blocks HTTP requests from HTTPS pages, localhost included. Use the local server option (`http://localhost:8000`) on macOS, or use the CSV queue.

- **Extensions**: uBlock Origin's *Block Outsider Intrusion into LAN* filter list blocks public sites from reaching `127.0.0.1`. Disable that list, or uBlock, for this site.

The status line under **Connect / Refresh** tells the cases apart:
- *"Anki is running, but AnkiConnect is refusing this site"*: the site isn't allowed yet. Click **Connect / Refresh** and answer Anki's dialog, or add the origin by hand.
- *"Can't reach AnkiConnect"*: Anki isn't open, or the browser or an extension blocked the request (see above).
- *"Anki denied access"*: remove the site from `ignoreOriginList`.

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
- In Chrome for Android, open site settings for `necrypta.github.io` → **Insecure content** → **Allow**. You may also need to allow local network access.
- Skip AnkiConnect on the tablet. Use **Queue CSV**, then **Triage → Download UTF-8 CSV**, and import the file in AnkiDroid or AnkiMobile.

The tablet keeps its own IndexedDB dictionary, so load the dictionary files on the tablet as well.

### Moving your data between devices (Backup & sync)

Each browser keeps its own data, so the app doesn't sync between your laptop and phone on its own. Cards still travel through AnkiWeb as usual. For everything else, use **Settings → Backup & sync**:

1. On the laptop, press **Export backup**. It saves `jpminer-backup-YYYY-MM-DD.json`. On phones that support sharing, **Share…** sends the file straight to Drive, a chat app and so on.
2. Move the file to the phone, then press **Import backup…** there and pick it.

The file holds:
- settings
- your known/unknown marks
- your names ("This is a name" / "Not a name")
- the known words last synced from Anki, so the phone highlights 1T sentences even without AnkiConnect
- custom phrases
- the CSV queue
- e-book reading positions

It does not include:
- **Dictionaries:** import them on each device.
- **The AnkiConnect API key:** never written to the file.

When importing, choose how the file is applied:
- **Merge** (default): adds the file's marks, phrases, queued cards and Anki words to what the browser already has, and never removes anything. Where the two disagree, the file's mark wins. For each book, the position read most recently is kept. Swapping files in both directions is safe.
- **Replace**: makes the browser match the file exactly. Use it to carry over removals, e.g. marks you cleared on the other device.

With **Also take settings from the backup** ticked, the deck, fields, limits, theme and font follow the file. Each device keeps its own Anki address, text hooker settings, font size and zoom; these are taken from the file only if the device still has the defaults. The app reloads after an import.

---

## 4. Dictionaries

Look up order: **local IndexedDB dictionary → online Jisho fallback**.

### Offline dictionary (recommended)
Open **Settings → Dictionary** and choose files, or drop them onto the box. It accepts:
- **Yomitan dictionary `.zip` files**, imported directly with no unzipping. For example, [Jitendex](https://jitendex.org/pages/downloads.html) (download the *Yomitan* version) or JMdict for Yomitan. The app reads `index.json` for the title and imports every `term_bank_*.json`. Tag, frequency and kanji banks are skipped. Jitendex's numbered senses, part-of-speech labels and gloss lists are kept; example sentences and cross-references are left out.
- **Unzipped Yomitan term banks**: select all the `term_bank_*.json` files at once.
- **JMdict JSON** in the [jmdict-simplified](https://github.com/scriptin/jmdict-simplified) format (`jmdict-eng-*.json`, with a top-level `words` array). The full file is over 100 MB; the `common` build is gentler on tablets.
- Simple JSON arrays of `{ term, reading, glossary }` objects.

**Several dictionaries**: every imported dictionary is listed under **Settings → Dictionary**.
- Untick one to stop using it.
- Use ↑ / ↓ to set the order: the top one is shown first.
- 🗑 deletes one dictionary (for example to re-import a newer version) and leaves the others in place.
- When a word has entries in several dictionaries, the popup shows a chip per dictionary (plus **All**) so you can switch between them. Your last choice is remembered.
- Loose `term_bank_*.json` files selected together with their `index.json` are grouped under the dictionary's title.

Entries are stored in IndexedDB in this browser. Lookups stay instant and work offline after one import per device. Large dictionaries take a minute or two to import; a progress bar shows how far along it is. Importing the same dictionary twice is refused; delete it with 🗑 first to re-import it. Zip import needs a browser with `DecompressionStream`: Chrome/Edge 80+, Firefox 113+ or Safari 16.4+.

### Names (JMnedict)

Import the Yomitan build of **JMnedict** like any other dictionary. It is recognised as a **names dictionary** from its title or its name tags, and its row gets **Names** ticked. Untick it if the detection is wrong, or tick it for another names dictionary. A JMnedict imported before this feature existed is detected once on the next load.

A names dictionary is kept apart from your word dictionaries:
- **Names are never underlined** and never count toward 1T/2T, so you never mine them. A known name still gives a sentence context, so 「比企谷は呟いた。」 is 1T for 呟く.
- **Split names are joined.** The tokenizer often breaks names it doesn't know into pieces (比企 + 谷, 涼 + 宮). Up to four neighbouring kanji/katakana pieces are joined back when the result is a JMnedict name.
- **Words beat names.** JMnedict lists many ordinary words as names too (桜, 光, 大家), so a word in your other dictionaries stays a word.
- **Honorifics.** Before さん, くん, ちゃん, 様, 氏, 先輩 and similar, a JMnedict name counts as a name even if it is also a word (桜さん). Family and role words never count, whatever follows them (母さん, 大家さん, 王子様, 店員さん). An unknown word before an honorific is taken as a name even without JMnedict (ユウキくん).
- **Popup.** On a name, the JMnedict entry comes first and is tagged *name*. On a word, name entries come after the word's entries.

Fix mistakes from the popup:
- **This is a name** on an underlined word turns it into a name. For a name the tokenizer splits up, select the whole name first.
- **Not a name** on a name makes it a word again.

Both lists are under **Settings → Dictionary → Your names**, where ✕ undoes an entry, and they travel with **Backup & sync**.

### Online fallback
With no local match, the app queries `https://jisho.org/api/v1/search/words`. Jisho doesn't send CORS headers, so the app tries a direct request first and then goes through the **CORS proxy prefix** in settings. The default is `https://corsproxy.io/?url=`; `https://api.allorigins.win/raw?url=` also works. `{url}` placeholders are supported as well. The proxy sees the words you look up, so load a local dictionary if that matters to you. You can turn the fallback off in settings.

---

## 5. How words are recognised

- kuromoji (IPADIC) splits the text into words. Nouns, verbs, adjectives and adverbs count as words to learn.
- **What the marks mean:**

  | Mark | Meaning |
  | --- | --- |
  | Dotted orange underline | Unknown word |
  | Solid pink underline on a light background | The one unknown word of a 1T clause |
  | Solid green underline | One of the two unknown words of a 2T clause |
  | Blue background with a blue bar on the left | 1T clause |
  | Green background with a green bar on the left | 2T clause |
  | Thin blue line under the word (blue underline when unknown) | A **phrase**: a dictionary expression, idiom, proverb or yojijukugo, or a phrase you saved, merged into one unit (see [§6](#6-phrases-and-definitions)) |
  | No underline | Known words, grammar, particles and names |

- **Clauses:** 1T/2T is decided per clause, so one unknown word in a long sentence still highlights its clause. Commas, semicolons and colons (、，,；;：:) split clauses. Quotes, brackets and punctuation don't count toward a clause's length.
  - **Tiny fragments are merged:** a clause shorter than 6 characters (しかし、 / ふと、 / その時、) joins the clause after it, so a lone conjunction or interjection never becomes its own 1T. A short fragment at the end of the sentence (…見た、たぶん。) joins the clause before it. Several fragments in a row keep joining until the result is long enough.
  - **Cards keep the whole sentence:** mining from a clause sends the full sentence to Anki, with the word bolded.
  - **Counting:** the daily limits count per clause too. Two cards from two different 1T clauses of one sentence each count as **1T**; only two cards from the **same** clause make a 2T pair.
- **Not counted:** particles, grammar words (する, ある, いる, ない…), numbers, symbols, and names of people, places and organisations. Kana-only pronouns (これ, それ, なん…) are skipped; pronouns written with kanji (俺, 彼女, 貴方) count. Suffixes and dependent nouns count when written in kanji (歳 in 一七歳, 頃, 様, 事) but not in kana (さん, こと, の). Use **Make unknown** in the popup to count anything that isn't underlined.
- **Whole conjugated forms:** a verb or adjective is underlined together with its conjugation (悩み抜いて, 見上げた, 食べさせられた, 読んでいる), like Yomitan, and is looked up by its dictionary form. Selecting exactly that word is the same as clicking it.
- **Compounds missing from your dictionaries:** if a word such as 悩み抜く has no entry, the popup offers the dictionary words it's made of (悩み, 抜く) and says so. The popup opens on *My definition* for the whole word, with a definition built from its parts and **Save as phrase** to keep your own reading and definition. *Mark known* and *Make unknown* still apply to the whole word. A selection's *Built from* list splits such compounds the same way.
- **Junk filtering:** pieces kuromoji can't analyse, such as ぁん in うわぁん or a stray く, are never underlined.
- **Verb stems:** IPADIC sometimes tags a verb stem as a noun (咲き in 咲き散る). With a local dictionary loaded, such a stem is read as its verb (咲く) for known-word checks and lookups.
- **Popup order:** the text as written and its dictionary form come first, then conjugation guesses whose part of speech fits (a verb guess must be a verb entry). Homophones by reading are only shown for text written in kana.
- **Dictionary-guided fixes:** IPADIC lacks slang and many newer words, so キモく comes out as キモ (liver) + く. With a local dictionary loaded, the app joins such pieces, converts them to dictionary form (deinflection, like Yomitan and Nazeka: キモく → キモい) and treats the result as one word if the dictionary has it. Clicking a word also tries the longest dictionary match after deinflection; the popup shows how it was derived (e.g. キモく → キモい · adverbial). These fixes need a local dictionary, not just the Jisho fallback.

## 6. Phrases and definitions

- **Dictionary phrases**: when you import a dictionary, entries tagged as expressions, idioms, proverbs or yojijukugo (`exp`, `id`, `proverb`, `yoji`) become phrases. Wherever such a phrase appears, its words are merged into one unit, marked with a thin blue line under it. The unit is underlined as one word (in blue when unknown), counted as one unknown for 1T, and looked up and mined whole. Conjugated endings still match (e.g. 如し in its dictionary form).
- **Longest match**: clicking or hovering a word also searches your local dictionary for the longest entry starting at that word, like Nazeka does. Such entries come first in the popup's entry buttons (dashed border), and the whole match is bolded in the mined sentence.
- **Your own phrases**: select text in the VN log, a PDF or the triage view (drag with the mouse, or long-press and drag the handles on a tablet). The popup looks up exactly that text and offers **Save as phrase**. Saved phrases are stored in this browser and merged like dictionary phrases. Click one later to get **Remove phrase**.
- **Definitions for your own phrases**: a phrase made of several words usually has no dictionary entry, so the popup shows **My definition** instead:
  - The reading is filled in from the words; you can edit it.
  - **Built from** lists each word in the phrase with its first senses. Ticking senses fills the definition (e.g. `花びら: petal` / `静か: quiet`) until you type your own text, which is then kept as written.
  - **Save as phrase** saves the phrase together with its reading and definition. For a saved phrase, **Save definition** stores later edits.
  - Send to Anki and Queue CSV use that reading and definition.
  - If the dictionary does have an entry for the phrase, it is shown too, and **My definition** is an extra entry button.
  - Jisho results only count when they match the whole phrase.
- **Editing the sentence**: click **✎ Edit** under the context sentence in the popup (or double-click the sentence) to trim it, add context or fix texthooker noise. Enter or **Done** finishes, and **Reset** restores the original. The edited sentence is what Send to Anki and Queue CSV use. The target word stays bolded if it's still in the sentence; otherwise you get a warning.
- **Mark known / Make unknown**: the popup shows **Mark known** on underlined (unknown) words and **Make unknown** on everything else: words in your Known Words Source decks, words you marked known, and words that are normally skipped (particles, suffixes, grammar). Mark known removes the underline everywhere; Make unknown adds one, even for a word that's in Anki. 1T highlighting updates right away. Your marks are listed under **Settings → AnkiConnect → Your known/unknown marks**, where ✕ removes one. They're stored in this browser, override your decks and are kept across Anki syncs. Mining a word you made unknown makes it known again.
- **Words inside a phrase**: for a selection, a phrase or a longer match, the popup lists the phrase's words as chips (dashed = unknown, ✓ = known). Tap a chip to mark or unmark that word, or use **Mark all known**. **Also mark its words as known when mining** (on by default, remembered) marks them automatically when you send or queue the phrase, so mining 花びらが静か also marks 花びら and 静か known.
- **Several definitions**: the popup lists every sense with a checkbox. The first is ticked; tick any others, or use **All senses**. The card gets the ticked senses in dictionary order, numbered.

### Keyboard shortcuts

Every shortcut can be changed under **Settings → Keyboard shortcuts**. Click the key next to an action and press the new one, with Ctrl, Alt, Shift or ⌘ if you like. Esc cancels, and Backspace (or ✕) leaves the action without a key. A key can only do one thing, so giving it to a new action takes it away from the old one; a message says which. **Reset to defaults** restores the list below. Shortcuts never fire while you type in a text box, and they're saved with your settings (and in Backup & sync).

| Action | Default | When |
| --- | --- | --- |
| Send to Anki | S | popup open |
| Queue CSV | Q | popup open |
| Mark known / Make unknown | K | popup open |
| This is a name / Not a name | N | popup open |
| Edit the sentence | E | popup open |
| Tick all senses | A | popup open |
| Next / previous dictionary entry | ] / [ | popup open, several entries |
| Close popup | none (Esc always works) | popup open |
| Full screen on / off | F | E-books, with a book open |
| Next / previous page | none (the arrow keys etc. always work) | E-books, with a book open |
| Go to VN Reader / E-books / Triage | Alt+1 / Alt+2 / Alt+3 | anywhere |
| Open / close settings | , | anywhere |

A key that doesn't apply right now (e.g. S with no popup open) does nothing and reaches the page as usual. The Send and Queue buttons show their key in their tooltip.

## 7. Texthooker (VN mode)

- **Clipboard polling**: enable Textractor's *Copy to Clipboard* extension, then tick **Clipboard polling**. The app reads the clipboard every ~400 ms (adjustable) and adds new Japanese text.
  - Browsers only allow `navigator.clipboard.readText()` while the page is **focused**. Chrome and Edge ask for clipboard permission once. Firefox asks with a paste prompt on every read, so Chromium is recommended. If the game window has focus, lines are picked up once you switch back to the browser.
- **WebSocket** (fully hands-free, even while the game has focus): install a Textractor WebSocket extension such as `textractor_websocket`, which listens on `ws://localhost:6677`. Then tick **WebSocket**. Plain-text and JSON (`{ "sentence": … }`) messages are both accepted.
- **Manual**: paste into the box at the bottom and press **Add** or Ctrl+Enter.
- **Text cleaner** (toggle): removes speaker brackets `【…】`, stray line breaks, and consecutive duplicate lines. The individual rules are under **Settings → Texthooker**.
- **Open reader** opens a separate, bare window with only the text (like Nazeka's text grabber), which you can place over or beside the game. Lines hooked or typed in the main page appear there too and vice versa, and a line hooked in both windows is only added once. Words, the popup, mining and Mark known work in it as usual; known-word changes and display settings carry over between the windows. Its corner buttons are **Pause** (stop taking new lines in that window) and **Delete newest** (removes that line in both windows). Allow pop-ups for the site if the browser blocks it. As with the main page, clipboard polling only reads while that window is focused, so WebSocket is the hands-free option.
- **Load Sample Japanese Lines** is for checking tokenization, 1T highlighting and the popup without a game. It includes a duplicate line, a speaker name and a line break, so you can see the cleaner work.

---

## 8. E-books (PDF and EPUB)

### PDF

Open a local `.pdf`. Pages render lazily, and the transparent text layer is tokenized so you can tap words. Tapping a word extracts the **full sentence**, even when it spans several PDF text runs or lines. **Text view** shows the extracted page text as reflowed, annotated text, which is better for small screens. Scanned PDFs with no text layer need OCR first.

**Vertical text (縦書き)** is laid out as real vertical columns in the invisible text layer, so you can tap, Shift+hover and drag-select down a column (including kana). Both kinds of vertical PDF are handled: ones that use a vertical font (most publisher PDFs) and ones where each character is placed separately (many converted or OCR'd books). Drag down a column to select a phrase. The popup opens beside the column instead of over it.

Some PDFs (for example ones saved through iLovePDF or Word) draw kana with fonts that carry no character data. The real text is stored separately as *ActualText*, which PDF.js ignores, so those kana would otherwise be blank. JPMiner reads the ActualText from the page itself so that kana can be looked up. Furigana (small readings beside or above the text) are left out of the text layer so they don't end up in sentences. Presentation forms such as ︑ and ⾒ are converted to 、 and 見.

### Full screen

**⛶** in the toolbar switches to full screen: the app bar and toolbar disappear and only the book is left, with a slim bar at the bottom showing the page (and ✕ to leave). On phones and tablets it also uses the browser's full screen, so it looks like a reader app (iPhone Safari doesn't allow this for web pages, so there the browser bars stay). Turning pages, lookups and mining work as usual. **Esc** or ✕ leaves full screen.

### EPUB

Open a local `.epub` (DRM-free). The book is unzipped in the browser and shown one section (chapter) at a time; the section menu jumps between sections and the zoom buttons change the text size. The last position in each book (section and page) is remembered in this browser, so reopening the file continues where you stopped.

- **Pages** (default): each section is laid out as screen-sized pages, like an e-reader. The indicator shows `p. 3/12 · §9/44` (page in this section · section in the book). Turn pages with:
  - **‹ ›** buttons
  - the **mouse wheel**: one notch or trackpad swipe turns one page
  - the **keyboard**: ← / → in reading direction (in vertical books ← goes forward), PageDown / PageUp, Space / Shift+Space, ↓ / ↑
  - a **swipe** on a tablet (in vertical books, swipe right to go forward, as in a printed Japanese book)

  Turning past the last page opens the next section; turning back from the first page opens the end of the previous one. Changing zoom, font or window size keeps you on the same page.
- **Scroll**: the whole section is one block. Vertical text scrolls sideways (the mouse wheel moves through the columns); horizontal text scrolls down. ‹ › then move between sections.
- **Vertical books** are detected from the book itself (right-to-left page order or `writing-mode: vertical-rl` in its CSS). The direction menu (**Auto**) can force **Vertical** or **Horizontal** for any book.
- **Furigana** (`<ruby>`) is kept and shown, but left out of sentences, lookups and selections. Tate-chu-yoko numbers (e.g. 12 set upright in a column) and emphasis dots are kept.
- Words, 1T/2T highlighting, Shift+hover, selection lookups and Save as phrase work as in the other views; the popup opens beside the column in vertical text.
- The book's own styles and scripts are not used: only its text, ruby, headings, lists, tables and images are shown, in the app's font and colors. Links inside the book (table of contents, notes) open the right section.

---

## 9. Triage & Backlog

- **Post-Session Cleanup**: fetches today's notes (`added:1`) in the target deck. You can edit the definition or sentence field (`updateNoteFields`) or delete a note (`deleteNotes`). If a save fails, close that note in Anki's Browse window and try again.
- **Smart 1T Backlog Unsuspender**: loads the deck's suspended cards (`is:suspended`), tokenizes their sentence field against your current known words, and lists the ones whose sentence now has a 1T clause. Cards whose own target is the only unknown word of a 1T clause come first. **Unsuspend** (`unsuspend`) moves them into reviews.
- **CSV Queue**: review and remove queued cards, then **Download UTF-8 CSV**. The file starts with Anki import headers (`#separator:Comma`, `#html:true`, `#columns:…`). Anki 2.1.55+ and AnkiDroid 2.16+ map the columns automatically: Word, Reading, Definition, Sentence, Date.

---

## 10. Troubleshooting

| Symptom | Fix |
|---|---|
| "Tokenizer failed" | jsDelivr is blocked, or a content blocker is interfering. Tap the pill to retry. |
| Browser says the page is slowing it down | Tokenization normally runs in a background Web Worker (`js/tokenizer-worker.js`), so the page stays responsive while the dictionary loads. Hover the *Tokenizer ready* pill: if it says *main thread*, workers are blocked (for example when opened from `file://`), so serve the app over HTTP. |
| Nothing underlined | Known words not synced yet, or the Target Word Field mapping is wrong. Check *Known words* in Settings. |
| Every word underlined | The Known Words Source deck is empty or the wrong field is mapped. |
| Anki "not reachable" / "refusing this site" | Click **Connect / Refresh** and answer Anki's permission dialog; otherwise see the status message and section 2. |
| Duplicate error | The word is already in the target deck (AnkiConnect checks the note type's first field). |
| Popup shows no entries | Load a local dictionary, or check the CORS proxy setting. |

All settings, the CSV queue and the cached known words are stored in `localStorage`. The dictionary is stored in IndexedDB. Nothing leaves your device except AnkiConnect calls and the optional Jisho lookups.
