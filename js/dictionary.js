// js/dictionary.js
// Hybrid dictionary: offline IndexedDB (Yomitan term banks / JMdict JSON) with an
// online Jisho fallback, plus the floating lookup popup with mining actions.

import { katakanaToHiragana, hiraganaToKatakana, setPhrases, setDictionaryTerms, hasDictionaryTerm, analyzeSentenceAsync, setNameTerms, setNameOverrides } from './tokenizer.js';
import { deinflect, termsToTry, posAllowsType } from './deinflect.js';
import { addMinedNote, queueCsv, capStatus, capLimits, addLocalKnown, markUnknown } from './anki.js';
import { listZipEntries, readZipEntryText } from './zip.js';
import { onShortcut, shortcutHint } from './keys.js';

const DB_NAME = 'jpminer-dict';
const DB_VERSION = 1;
const TERMS = 'terms';
const META = 'meta';
const WRITE_BATCH = 5000;
const MAX_ENTRIES = 6;

let app = null;
let dbPromise = null;
let localCount = 0;
const lookupCache = new Map();

const ui = {};
const popupState = {
  entries: [],
  entryIdx: 0,
  selected: new Set([0]),
  query: null,
  anchor: null,
  requestId: 0,
  source: '',
};

/* ------------------------------------------------------------------------ */
/* IndexedDB                                                                 */
/* ------------------------------------------------------------------------ */

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('IndexedDB is not available in this browser.')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TERMS)) {
        const store = db.createObjectStore(TERMS, { keyPath: 'id', autoIncrement: true });
        store.createIndex('term', 'term', { unique: false });
        store.createIndex('reading', 'reading', { unique: false });
      }
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Dictionary database is blocked by another open tab.'));
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

async function countTerms() {
  const db = await openDb();
  return reqToPromise(db.transaction(TERMS).objectStore(TERMS).count());
}

async function getMeta(key) {
  const db = await openDb();
  const rec = await reqToPromise(db.transaction(META).objectStore(META).get(key));
  return rec ? rec.value : undefined;
}

async function setMeta(key, value) {
  const db = await openDb();
  const tx = db.transaction(META, 'readwrite');
  tx.objectStore(META).put({ key, value });
  await txDone(tx);
}

async function putBatch(records) {
  const db = await openDb();
  const tx = db.transaction(TERMS, 'readwrite');
  const store = tx.objectStore(TERMS);
  for (const r of records) store.add(r);
  await txDone(tx);
}

async function getByIndex(indexName, key) {
  const db = await openDb();
  return reqToPromise(db.transaction(TERMS).objectStore(TERMS).index(indexName).getAll(key, 50));
}

export async function clearDictionary() {
  const db = await openDb();
  const tx = db.transaction([TERMS, META], 'readwrite');
  tx.objectStore(TERMS).clear();
  tx.objectStore(META).clear();
  await txDone(tx);
  localCount = 0;
  lookupCache.clear();
  await refreshDictStatus();
  await refreshPhrases();
}

/* ------------------------------------------------------------------------ */
/* Phrases                                                                   */
/* ------------------------------------------------------------------------ */

const CUSTOM_PHRASES_KEY = 'jpminer.customPhrases';

/** Saved custom phrases as {text, reading, definition} (older versions stored plain strings). */
function readCustomPhraseList() {
  try {
    const list = JSON.parse(localStorage.getItem(CUSTOM_PHRASES_KEY) || '[]');
    if (!Array.isArray(list)) return [];
    return list
      .map((p) => (typeof p === 'string' ? { text: p, reading: '', definition: '' } : p))
      .filter((p) => p && typeof p.text === 'string' && p.text);
  } catch {
    return [];
  }
}

function writeCustomPhraseList(list) {
  const byText = new Map();
  for (const p of list) byText.set(p.text, { text: p.text, reading: p.reading || '', definition: p.definition || '' });
  try { localStorage.setItem(CUSTOM_PHRASES_KEY, JSON.stringify([...byText.values()])); } catch { /* quota */ }
}

export function getCustomPhrases() {
  return readCustomPhraseList().map((p) => p.text);
}

export function getCustomPhrase(text) {
  return readCustomPhraseList().find((p) => p.text === text) || null;
}

export function isCustomPhrase(text) {
  return !!getCustomPhrase(text);
}

/** Add or update a custom phrase (text + optional reading/definition). */
export async function saveCustomPhrase({ text, reading = '', definition = '' }) {
  const t = String(text || '').replace(/\s+/g, '');
  if (t.length < 2) throw new Error('Select at least two characters to save a phrase.');
  const list = readCustomPhraseList();
  const isNew = !list.some((p) => p.text === t);
  writeCustomPhraseList([...list.filter((p) => p.text !== t), { text: t, reading: reading.trim(), definition: definition.trim() }]);
  if (isNew) await refreshPhrases();
  return t;
}

export async function addCustomPhrase(text) {
  return saveCustomPhrase({ text });
}

export async function removeCustomPhrase(text) {
  writeCustomPhraseList(readCustomPhraseList().filter((p) => p.text !== text));
  await refreshPhrases();
}

/** Every distinct headword in IndexedDB (used once for dictionaries imported before term lists were stored). */
async function buildTermList() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const out = [];
    const req = db.transaction(TERMS).objectStore(TERMS).index('term').openKeyCursor(null, 'nextunique');
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        out.push(cursor.key);
        cursor.continue();
      } else {
        resolve(out);
      }
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Push dictionary expressions, custom phrases and the dictionary's headwords
 * to the tokenizer, then re-annotate.
 */
async function refreshPhrases() {
  let fromDict = [];
  let terms = [];
  try {
    fromDict = (await getMeta('phrases')) || [];
    terms = await getMeta('terms');
    if (!terms && (await countTerms()) > 0) {
      terms = await buildTermList();
      await setMeta('terms', terms);
    }
  } catch { /* no IndexedDB */ }
  let names = [];
  try {
    const files = (await getMeta('files')) || [];
    nameSources = new Set(files.filter((f) => f.names).map(fileSource));
    if (files.some((f) => f.names && dictEnabled(fileSource(f)))) names = (await getMeta('nameTerms')) || [];
  } catch { /* no IndexedDB */ }
  setPhrases([...fromDict, ...getCustomPhrases()]);
  setDictionaryTerms(new Set(terms || []));
  setNameTerms(new Set(names));
  applyNameOverrides();
  app.emit('known-changed');
}

/* ---- The user's own names ("This is a name" / "Not a name") ---- */

const NAMES_KEY = 'jpminer.names';
const NOT_NAMES_KEY = 'jpminer.notNames';
let nameSources = new Set();

function readList(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [];
  } catch {
    return [];
  }
}

function writeList(key, list) {
  try { localStorage.setItem(key, JSON.stringify([...new Set(list)])); } catch { /* quota */ }
}

function applyNameOverrides() {
  setNameOverrides(readList(NAMES_KEY), readList(NOT_NAMES_KEY));
  renderNameList();
}

/** Treat text as a name (on) or never as a name (off). */
export function setIsName(text, on) {
  const names = readList(NAMES_KEY).filter((n) => n !== text);
  const not = readList(NOT_NAMES_KEY).filter((n) => n !== text);
  if (on) names.push(text); else not.push(text);
  writeList(NAMES_KEY, names);
  writeList(NOT_NAMES_KEY, not);
  applyNameOverrides();
  app.emit('known-changed');
}

/** Forget a name override either way. */
function clearNameOverride(text) {
  writeList(NAMES_KEY, readList(NAMES_KEY).filter((n) => n !== text));
  writeList(NOT_NAMES_KEY, readList(NOT_NAMES_KEY).filter((n) => n !== text));
  applyNameOverrides();
  app.emit('known-changed');
}

function renderNameList() {
  if (!ui.nameList) return;
  const names = readList(NAMES_KEY).map((n) => [n, true]);
  const not = readList(NOT_NAMES_KEY).map((n) => [n, false]);
  const all = [...names, ...not];
  if (ui.nameCount) ui.nameCount.textContent = String(all.length);
  ui.nameList.textContent = '';
  for (const [text, isName] of all) {
    ui.nameList.appendChild(el('li', {}, [
      el('span', { lang: 'ja', text }),
      el('span', { class: `tag ${isName ? 'good' : ''}`, text: isName ? 'name' : 'not a name' }),
      el('button', { type: 'button', class: 'icon-btn', text: '✕', title: 'Remove', 'aria-label': `Remove ${text}`, onclick: () => clearNameOverride(text) }),
    ]));
  }
}

/* ---- Rebuilding the headword lists; deleting one dictionary ---- */

/**
 * Re-read every stored entry to rebuild the word, name and phrase lists,
 * deleting the entries of `remove` on the way.
 */
async function rebuildTermLists({ remove = null } = {}) {
  const db = await openDb();
  const files = (await getMeta('files')) || [];
  const names = new Set(files.filter((f) => f.names).map(fileSource));
  const terms = new Set();
  const nameTerms = new Set();
  const phrases = new Set();
  const total = await countTerms();
  const CHUNK = 20000;
  let last = null;
  let seen = 0;
  for (;;) {
    const range = last === null ? null : IDBKeyRange.lowerBound(last, true);
    const recs = await reqToPromise(db.transaction(TERMS).objectStore(TERMS).getAll(range, CHUNK));
    if (!recs.length) break;
    last = recs[recs.length - 1].id;
    const dead = [];
    const words = [];
    for (const r of recs) {
      const src = r.source || LOCAL_SOURCE;
      if (remove !== null && src === remove) dead.push(r.id);
      else if (names.has(src)) nameTerms.add(r.term);
      else { terms.add(r.term); words.push(r); }
    }
    for (const ph of collectPhrases(words)) phrases.add(ph);
    if (dead.length) {
      const tx = db.transaction(TERMS, 'readwrite');
      const store = tx.objectStore(TERMS);
      for (const id of dead) store.delete(id);
      await txDone(tx);
    }
    seen += recs.length;
    setDictProgress(total ? seen / total : 1);
    setDictStatus(`${remove !== null ? 'Removing' : 'Updating'}… ${seen.toLocaleString()} / ${total.toLocaleString()} entries`);
    if (recs.length < CHUNK) break;
  }
  await setMeta('terms', [...terms]);
  await setMeta('nameTerms', [...nameTerms]);
  await setMeta('phrases', [...phrases]);
}

async function withDictBusy(fn) {
  setDictBusy(true);
  try {
    await fn();
  } finally {
    setDictBusy(false);
    lookupCache.clear();
    await refreshDictStatus();
    await refreshPhrases();
  }
}

/** Delete one imported dictionary's entries. */
export async function deleteDictionary(source) {
  await withDictBusy(async () => {
    const files = ((await getMeta('files')) || []).filter((f) => fileSource(f) !== source);
    await setMeta('files', files);
    await rebuildTermLists({ remove: source });
    const s = app.settings;
    if (Array.isArray(s.dictOrder)) s.dictOrder = s.dictOrder.filter((x) => x !== source);
    if (Array.isArray(s.dictDisabled)) s.dictDisabled = s.dictDisabled.filter((x) => x !== source);
    app.saveSettings();
  });
}

/** Mark a dictionary as a names dictionary (JMnedict) or as an ordinary one. */
export async function setNamesDictionary(source, on) {
  await withDictBusy(async () => {
    const files = (await getMeta('files')) || [];
    for (const f of files) if (fileSource(f) === source) f.names = on;
    await setMeta('files', files);
    await rebuildTermLists();
  });
}

/** Dictionaries imported before names were kept apart: detect JMnedict by its title once. */
async function migrateNames() {
  try {
    if ((await getMeta('namesVersion')) === 1) return;
    const files = (await getMeta('files')) || [];
    let found = false;
    for (const f of files) {
      if (f.names === undefined) f.names = isNamesTitle(fileSource(f)) || isNamesTitle(f.name);
      if (f.names) found = true;
    }
    if (files.length) await setMeta('files', files);
    if (found) await withDictBusy(() => rebuildTermLists());
    await setMeta('namesVersion', 1);
  } catch (err) {
    console.warn('Names migration failed', err);
  }
}

/* ------------------------------------------------------------------------ */
/* Parsing                                                                   */
/* ------------------------------------------------------------------------ */

const SKIP_SC_CONTENT = new Set([
  'example-sentence', 'example-sentence-a', 'example-sentence-b', 'attribution', 'backlink', 'forms',
  'xref', 'xref-content', 'xref-glossary', 'antonym', 'antonym-content', 'references', 'extra-info',
  'field-info', 'dialect-info', 'sense-note', 'lang-source', 'lang-source-wasei',
]);
const BLOCK_TAGS = new Set(['div', 'li', 'ol', 'ul', 'p', 'tr', 'table', 'details', 'summary', 'th', 'td']);

function dataContent(node) {
  return node && typeof node === 'object' && node.data ? node.data.content : undefined;
}

/** Text of a part-of-speech span: prefer its visible short label ("noun") over the long title. */
function posLabel(node) {
  const text = structuredToText(node.content, null).trim();
  return text || (node.title || '').trim();
}

/** Flatten Yomitan structured-content into text lines; POS spans are collected separately. */
function structuredToText(node, posOut) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map((n) => structuredToText(n, posOut)).join('');
  if (typeof node !== 'object') return '';
  const tag = node.tag;
  if (tag === 'rt' || tag === 'rp' || tag === 'img') return '';
  if (tag === 'br') return '\n';
  const dc = dataContent(node);
  if (dc && SKIP_SC_CONTENT.has(dc)) return '';
  if (dc === 'part-of-speech-info' || dc === 'misc-info') {
    const label = posLabel(node);
    if (posOut && label) posOut.push(label);
    return '';
  }
  const inner = structuredToText(node.content, posOut);
  return BLOCK_TAGS.has(tag) ? `\n${inner}\n` : inner;
}

function toLines(text) {
  return text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/**
 * Split structured content into senses. Dictionaries such as Jitendex mark
 * each sense with data.content = "sense" and its glosses with "glossary";
 * part-of-speech spans apply to their sense or to the enclosing sense group.
 * Returns [] when the content has no sense markers.
 */
function structuredToSenses(content) {
  const senses = [];
  const walk = (node, groupPos, sense) => {
    if (node == null || typeof node === 'string') return;
    if (Array.isArray(node)) { for (const n of node) walk(n, groupPos, sense); return; }
    if (typeof node !== 'object') return;
    const dc = dataContent(node);
    if (dc && SKIP_SC_CONTENT.has(dc)) return;
    if (dc === 'part-of-speech-info' || dc === 'misc-info') {
      const label = posLabel(node);
      if (label) (sense ? sense.pos : groupPos).push(label);
      return;
    }
    if (dc === 'sense-group') { walk(node.content, [...groupPos], sense); return; }
    if (dc === 'sense' && !sense) {
      const s = { pos: [], glosses: [], groupPos, node };
      senses.push(s);
      walk(node.content, groupPos, s);
      return;
    }
    if (dc === 'glossary' && sense) {
      sense.glosses.push(...toLines(structuredToText(node.content, null)));
      return;
    }
    walk(node.content, groupPos, sense);
  };
  walk(content, [], null);
  return senses
    .map((s) => ({
      pos: [...new Set([...s.groupPos, ...s.pos])],
      glosses: s.glosses.length ? s.glosses : toLines(structuredToText(s.node.content, null)),
    }))
    .filter((s) => s.glosses.length);
}

/** Convert a Yomitan glossary array into senses. */
function glossaryToSenses(glossary) {
  const senses = [];
  const plain = { pos: [], glosses: [] };
  for (const g of glossary || []) {
    if (typeof g === 'string') { plain.glosses.push(g); continue; }
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue; // deinflection refs
    if (g.type === 'text' && g.text) { plain.glosses.push(g.text); continue; }
    if (g.type !== 'structured-content') continue; // images
    const structured = structuredToSenses(g.content);
    if (structured.length) {
      senses.push(...structured);
    } else {
      const pos = [];
      const lines = toLines(structuredToText(g.content, pos));
      if (lines.length) senses.push({ pos: [...new Set(pos)], glosses: lines });
    }
  }
  if (plain.glosses.length) senses.unshift(plain);
  return senses;
}

function splitTags(s) {
  return String(s || '').split(/\s+/).filter((t) => t && !/^[★⭐P\d]+$/.test(t) && !t.startsWith('⭐'));
}

function parseYomitanTermBank(rows, source) {
  const out = [];
  for (const e of rows) {
    if (!Array.isArray(e) || typeof e[0] !== 'string') continue;
    const [term, reading, defTags, rules, score, glossary, , termTags] = e;
    const senses = glossaryToSenses(glossary);
    if (!senses.length) continue;
    const entryPos = [...new Set([...splitTags(defTags), ...splitTags(rules)])];
    for (const sense of senses) if (!sense.pos.length) sense.pos = entryPos;
    const tags = [...new Set([...splitTags(defTags), ...splitTags(termTags)])];
    out.push({ term, reading: reading || term, senses, tags, score: Number(score) || 0, source });
  }
  return out;
}

function parseJmdictSimplified(words, tagMap, source) {
  const out = [];
  const tagLabel = (t) => t;
  for (const w of words) {
    const kanji = (w.kanji || []).map((k) => ({ text: k.text, common: !!k.common }));
    const kana = (w.kana || []).map((k) => ({ text: k.text, common: !!k.common, applies: k.appliesToKanji || ['*'] }));
    const senses = (w.sense || []).map((s) => ({
      pos: (s.partOfSpeech || []).map(tagLabel),
      misc: s.misc || [],
      glosses: (s.gloss || []).filter((g) => !g.lang || g.lang === 'eng').map((g) => g.text).filter(Boolean),
      appliesToKanji: s.appliesToKanji || ['*'],
      appliesToKana: s.appliesToKana || ['*'],
    })).filter((s) => s.glosses.length);
    if (!senses.length) continue;
    const common = kanji.some((k) => k.common) || kana.some((k) => k.common);
    const strip = (s) => ({ pos: s.pos, glosses: s.glosses });
    const tags = [...new Set(senses.flatMap((s) => [...s.pos, ...s.misc]))];
    if (kanji.length) {
      for (const k of kanji) {
        const r = kana.find((x) => x.applies.includes('*') || x.applies.includes(k.text)) || kana[0];
        const reading = r ? r.text : k.text;
        const sense = senses.filter((s) => (s.appliesToKanji.includes('*') || s.appliesToKanji.includes(k.text))).map(strip);
        if (sense.length) out.push({ term: k.text, reading, senses: sense, tags, score: common ? 100 : 0, source });
      }
      // Kana spellings that apply to no kanji (e.g. search-only forms) get their own record.
      for (const r of kana.filter((x) => Array.isArray(x.applies) && x.applies.length === 0)) {
        const sense = senses.filter((s) => s.appliesToKana.includes('*') || s.appliesToKana.includes(r.text)).map(strip);
        if (sense.length) out.push({ term: r.text, reading: r.text, senses: sense, tags, score: r.common ? 100 : 0, source });
      }
    } else {
      for (const r of kana) {
        const sense = senses.filter((s) => s.appliesToKana.includes('*') || s.appliesToKana.includes(r.text)).map(strip);
        if (sense.length) out.push({ term: r.text, reading: r.text, senses: sense, tags, score: r.common ? 100 : 0, source });
      }
    }
  }
  return out;
}

function parseGenericArray(items, source) {
  const out = [];
  for (const o of items) {
    if (!o || typeof o !== 'object') continue;
    const term = o.term || o.expression || o.word || o.kanji || o.headword || o.japanese;
    if (typeof term !== 'string' || !term) continue;
    const reading = o.reading || o.kana || o.furigana || term;
    let glosses = o.glossary || o.meanings || o.definitions || o.gloss || o.meaning || o.definition || o.english || [];
    if (!Array.isArray(glosses)) glosses = String(glosses).split(/\s*;\s*/);
    glosses = glosses.map((g) => (typeof g === 'string' ? g : (g && (g.text || g.gloss)) || '')).filter(Boolean);
    if (!glosses.length) continue;
    let pos = o.pos || o.partOfSpeech || o.parts_of_speech || [];
    if (!Array.isArray(pos)) pos = String(pos).split(/[\s,]+/).filter(Boolean);
    out.push({ term, reading: String(reading), senses: [{ pos, glosses }], score: Number(o.score) || 0, source });
  }
  return out;
}

// Tags/labels marking multi-word expressions, idioms and proverbs in JMdict-based
// dictionaries (Yomitan tags, Jitendex labels, jmdict-simplified codes).
const PHRASE_TAG_RE = /^(exp\b|expressions?\b|id$|idiom|proverb|yoji|saying|phrase)/i;

/** Terms of the parsed records that are expressions/idioms/proverbs (≥ 3 chars). */
export function collectPhrases(records) {
  const out = new Set();
  for (const r of records) {
    if (!r.term || r.term.length < 3) continue;
    const labels = [...(r.tags || []), ...r.senses.flatMap((s) => s.pos || [])];
    if (labels.some((l) => PHRASE_TAG_RE.test(String(l).trim()))) out.add(r.term);
  }
  return out;
}

/**
 * Detect the dictionary JSON format and convert it to term records.
 * @returns {{kind:string, records:Array<object>, title?:string}}
 */
export function parseDictionaryJson(data, source) {
  if (Array.isArray(data)) {
    if (!data.length) return { kind: 'empty', records: [] };
    const first = data[0];
    if (Array.isArray(first)) {
      if (first.length >= 6 && typeof first[0] === 'string') return { kind: 'yomitan-terms', records: parseYomitanTermBank(data, source) };
      if (first.length === 3 && typeof first[1] === 'string') return { kind: 'yomitan-meta', records: [] };
      if (first.length >= 4 && typeof first[0] === 'string' && typeof first[2] === 'string') return { kind: 'yomitan-tags', records: [] };
      return { kind: 'unknown', records: [] };
    }
    if (first && typeof first === 'object') {
      if (Array.isArray(first.kanji) || Array.isArray(first.kana)) return { kind: 'jmdict', records: parseJmdictSimplified(data, null, source) };
      return { kind: 'generic', records: parseGenericArray(data, source) };
    }
    return { kind: 'unknown', records: [] };
  }
  if (data && typeof data === 'object') {
    if (Array.isArray(data.words)) return { kind: 'jmdict', records: parseJmdictSimplified(data.words, data.tags, source), title: data.dictDate ? `JMdict ${data.dictDate}` : 'JMdict' };
    if (Array.isArray(data.entries)) return { kind: 'generic', records: parseGenericArray(data.entries, source) };
    if (data.title && (data.format || data.version || data.revision)) return { kind: 'yomitan-index', records: [], title: data.title };
  }
  return { kind: 'unknown', records: [] };
}

let importPhrases = new Set();
let importTerms = new Set();
let importNameTerms = new Set();

/* ---- Names dictionaries (JMnedict) ---- */

// JMnedict name-type tags (Yomitan builds and jmdict-simplified codes).
const NAME_TAGS = new Set(['surname', 'given', 'fem', 'masc', 'person', 'place', 'unclass', 'company', 'organization',
  'station', 'product', 'work', 'group', 'char', 'creat', 'dei', 'doc', 'ev', 'fict', 'leg', 'myth', 'obj', 'oth',
  'relig', 'serv', 'ship', 'name', 'name-fem', 'name-masc', 'name-given', 'name-surname', 'name-place']);
const NAMES_TITLE_RE = /jmnedict|enamdict|\bnames?\b|人名/i;

export function isNamesTitle(title) {
  return NAMES_TITLE_RE.test(String(title || ''));
}

/** Whether parsed records look like a names dictionary (most entries carry a name-type tag). */
export function looksLikeNames(records) {
  const sample = records.slice(0, 500);
  if (sample.length < 20) return false;
  const named = sample.filter((r) => recordLabels(r).some((l) => NAME_TAGS.has(String(l).toLowerCase()))).length;
  return named / sample.length >= 0.6;
}

async function storeRecords(records, label, done, total, names = false) {
  if (names) {
    for (const r of records) importNameTerms.add(r.term);
  } else {
    for (const phrase of collectPhrases(records)) importPhrases.add(phrase);
    for (const r of records) importTerms.add(r.term);
  }
  for (let i = 0; i < records.length; i += WRITE_BATCH) {
    await putBatch(records.slice(i, i + WRITE_BATCH));
    setDictStatus(`Importing ${label}: ${Math.min(i + WRITE_BATCH, records.length).toLocaleString()} / ${records.length.toLocaleString()} entries…`);
  }
  setDictProgress(total ? done / total : 1);
}

function parseJsonText(text, name, source) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
  return parseDictionaryJson(data, source);
}

const naturalCompare = new Intl.Collator(undefined, { numeric: true }).compare;

/** Import a Yomitan dictionary .zip (index.json + term_bank_*.json). */
async function importZip(file, loaded) {
  const entries = await listZipEntries(file);
  const base = (n) => n.split('/').pop();
  const indexEntry = entries.find((e) => base(e.name) === 'index.json');
  let title = file.name.replace(/\.zip$/i, '');
  let revision = '';
  if (indexEntry) {
    try {
      const index = JSON.parse(await readZipEntryText(file, indexEntry));
      title = index.title || title;
      revision = index.revision || '';
    } catch { /* keep the file name */ }
  }
  const banks = entries.filter((e) => /^term_bank_\d+\.json$/i.test(base(e.name))).sort((x, y) => naturalCompare(x.name, y.name));
  const jsonFiles = banks.length ? banks : entries.filter((e) => /\.json$/i.test(e.name) && e !== indexEntry && !/^(tag|term_meta|kanji|kanji_meta)_bank_/i.test(base(e.name)));
  if (!jsonFiles.length) throw new Error(`${file.name} contains no term banks (is it a Yomitan term dictionary?)`);
  // Titles such as "Jitendex.org [2026-11-01]" already carry the version; add the revision only if missing.
  const label = revision && !title.includes(String(revision).slice(0, 4)) ? `${title} (${revision})` : title;
  if (loaded.some((d) => d.name === label)) {
    throw new Error(`"${label}" is already imported. Clear the local dictionary first to re-import it.`);
  }
  let count = 0;
  let names = isNamesTitle(title);
  for (let i = 0; i < jsonFiles.length; i++) {
    const entry = jsonFiles[i];
    setDictStatus(`Unzipping ${base(entry.name)} (${i + 1}/${jsonFiles.length})…`);
    const parsed = parseJsonText(await readZipEntryText(file, entry), entry.name, title);
    if (i === 0 && !names) names = looksLikeNames(parsed.records);
    await storeRecords(parsed.records, `${title} ${i + 1}/${jsonFiles.length}`, i + 1, jsonFiles.length, names);
    count += parsed.records.length;
    await new Promise((r) => setTimeout(r, 0)); // let the page breathe between banks
  }
  loaded.push({ name: label, kind: 'yomitan-zip', count, source: title, names });
  return count;
}

/** Load dictionary files (.zip or .json) into IndexedDB. */
export async function loadDictionaryFiles(files) {
  const list = [...files].sort((x, y) => naturalCompare(x.name, y.name));
  // Loose Yomitan files: name the term banks after the index.json title if it was selected too.
  let batchTitle = '';
  const indexFile = list.find((f) => f.name.toLowerCase() === 'index.json');
  if (indexFile) {
    try { batchTitle = JSON.parse(await indexFile.text()).title || ''; } catch { /* ignore */ }
  }
  let batchRow = null;
  let added = 0;
  const skipped = [];
  const loaded = (await getMeta('files')) || [];
  importPhrases = new Set();
  importTerms = new Set();
  importNameTerms = new Set();
  setDictBusy(true);
  try {
    for (let fi = 0; fi < list.length; fi++) {
      const file = list[fi];
      setDictProgress(fi / list.length);
      try {
        if (/\.zip$/i.test(file.name) || /zip/.test(file.type)) {
          added += await importZip(file, loaded);
        } else {
          setDictStatus(`Reading ${file.name} (${fi + 1}/${list.length})…`);
          const isBank = /^term_bank_\d+\.json$/i.test(file.name);
          const source = isBank && batchTitle ? batchTitle : file.name.replace(/\.json$/i, '');
          const parsed = parseJsonText(await file.text(), file.name, source);
          if (!parsed.records.length) {
            if (!['yomitan-index', 'yomitan-meta', 'yomitan-tags'].includes(parsed.kind)) skipped.push(`${file.name} (${parsed.kind})`);
            continue;
          }
          if (isBank && batchTitle && loaded.some((d) => d.source === batchTitle && d !== batchRow)) {
            throw new Error(`"${batchTitle}" is already imported. Clear the local dictionary first to re-import it.`);
          }
          const names = batchRow ? batchRow.names : (isNamesTitle(source) || isNamesTitle(parsed.title) || looksLikeNames(parsed.records));
          await storeRecords(parsed.records, file.name, fi + 1, list.length, names);
          added += parsed.records.length;
          if (isBank && batchTitle) {
            if (!batchRow) {
              batchRow = { name: batchTitle, kind: 'yomitan-json', count: 0, source: batchTitle, names };
              loaded.push(batchRow);
            }
            batchRow.count += parsed.records.length;
          } else {
            loaded.push({ name: parsed.title || file.name, kind: parsed.kind, count: parsed.records.length, source, names });
          }
        }
      } catch (err) {
        skipped.push(err.message);
      }
      await setMeta('files', loaded);
    }
    if (importPhrases.size) {
      const existing = (await getMeta('phrases')) || [];
      await setMeta('phrases', [...new Set([...existing, ...importPhrases])]);
    }
    if (importTerms.size) {
      const existing = (await getMeta('terms')) || (await buildTermList());
      await setMeta('terms', [...new Set([...existing, ...importTerms])]);
    }
    await setMeta('namesVersion', 1);
    if (importNameTerms.size) {
      const existing = (await getMeta('nameTerms')) || [];
      await setMeta('nameTerms', [...new Set([...existing, ...importNameTerms])]);
    }
  } finally {
    importPhrases = new Set();
    importTerms = new Set();
    importNameTerms = new Set();
    setDictBusy(false);
    lookupCache.clear();
    await refreshDictStatus();
    await refreshPhrases();
  }
  if (skipped.length) app.toast(`Imported ${added.toLocaleString()} entries. Skipped: ${skipped.join('; ')}`, added ? '' : 'error');
  else app.toast(`Imported ${added.toLocaleString()} dictionary entries.`, 'success');
  return added;
}

async function refreshDictStatus() {
  try {
    localCount = await countTerms();
    const files = (await getMeta('files')) || [];
    renderDictList(files);
    if (localCount) {
      setDictStatus(`${localCount.toLocaleString()} entries stored · offline lookups enabled.`);
    } else {
      setDictStatus(app.settings.onlineFallback
        ? 'No local dictionary loaded — using online Jisho lookups.'
        : 'No local dictionary loaded and online fallback is off.');
    }
  } catch (err) {
    setDictStatus(err.message);
  }
}

/** Dictionary name used on its records (older imports didn't store it). */
function fileSource(f) {
  if (f.source) return f.source;
  if (f.kind === 'yomitan-zip') return f.name.replace(/\s\([^()]*\)$/, '');
  return f.name.replace(/\.json$/i, '');
}

let lastDictFiles = [];

/** Imported dictionaries with an on/off switch and priority order (top = shown first). */
function renderDictList(files) {
  if (!ui.dictList) return;
  lastDictFiles = files;
  const sources = [...new Set(files.map(fileSource))];
  sources.sort((x, y) => dictRank(x) - dictRank(y));
  const counts = new Map();
  const namesFlag = new Map();
  for (const f of files) {
    counts.set(fileSource(f), (counts.get(fileSource(f)) || 0) + Number(f.count || 0));
    if (f.names) namesFlag.set(fileSource(f), true);
  }
  ui.dictList.textContent = '';
  const save = (order, disabled) => {
    app.settings.dictOrder = order;
    app.settings.dictDisabled = [...disabled];
    app.saveSettings();
    lookupCache.clear();
    renderDictList(lastDictFiles);
  };
  sources.forEach((src, i) => {
    const prefs = dictPrefs();
    const toggle = el('input', {
      type: 'checkbox',
      checked: !prefs.disabled.has(src),
      title: 'Use this dictionary for lookups',
      onchange: () => {
        const disabled = new Set(dictPrefs().disabled);
        if (toggle.checked) disabled.delete(src); else disabled.add(src);
        save(sources, disabled);
        if (namesFlag.get(src)) refreshPhrases();
      },
    });
    const move = (delta) => {
      const order = sources.slice();
      const j = i + delta;
      [order[i], order[j]] = [order[j], order[i]];
      save(order, dictPrefs().disabled);
    };
    ui.dictList.appendChild(el('li', { class: toggle.checked ? '' : 'dict-off' }, [
      el('label', { class: 'dict-toggle' }, [toggle, el('span', { class: 'dict-name', text: src })]),
      el('span', { class: 'dict-count', text: `${(counts.get(src) || 0).toLocaleString()} entries` }),
      el('label', { class: 'dict-names', title: 'Names dictionary (e.g. JMnedict): its words are treated as names, which are never underlined or counted' }, [
        el('input', {
          type: 'checkbox',
          checked: namesFlag.get(src) || false,
          onchange: async (e) => {
            await setNamesDictionary(src, e.target.checked);
            app.toast(e.target.checked ? `「${src}」 is now used for names.` : `「${src}」 is now an ordinary dictionary.`);
          },
        }),
        el('span', { text: 'Names' }),
      ]),
      el('span', { class: 'dict-order' }, [
        el('button', { type: 'button', class: 'icon-btn dict-move', text: '↑', title: 'Show earlier', disabled: i === 0, onclick: () => move(-1) }),
        el('button', { type: 'button', class: 'icon-btn dict-move', text: '↓', title: 'Show later', disabled: i === sources.length - 1, onclick: () => move(1) }),
        el('button', {
          type: 'button',
          class: 'icon-btn dict-delete',
          text: '🗑',
          title: 'Delete this dictionary',
          'aria-label': `Delete ${src}`,
          onclick: async () => {
            if (!confirm(`Delete 「${src}」 from this browser? You can import it again later.`)) return;
            await deleteDictionary(src);
            app.toast(`Deleted 「${src}」.`);
          },
        }),
      ]),
    ]));
  });
}

function setDictStatus(msg) {
  if (ui.dictStatus) ui.dictStatus.textContent = msg;
}

function setDictProgress(fraction) {
  if (!ui.dictProgress) return;
  ui.dictProgress.firstElementChild.style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

function setDictBusy(busy) {
  if (ui.dictProgress) ui.dictProgress.hidden = !busy;
  if (ui.drop) ui.drop.classList.toggle('busy', busy);
  if (ui.files) ui.files.disabled = busy;
  if (ui.clear) ui.clear.disabled = busy;
  setDictProgress(0);
}

/* ------------------------------------------------------------------------ */
/* Lookup                                                                    */
/* ------------------------------------------------------------------------ */

/* ---- Dictionary preferences: order and enabled state ---- */

const LOCAL_SOURCE = 'Local dictionary';
const KANA_ONLY_TEXT = /^[ぁ-ヿー]+$/;

function dictPrefs() {
  const s = app.settings;
  return {
    order: Array.isArray(s.dictOrder) ? s.dictOrder : [],
    disabled: new Set(Array.isArray(s.dictDisabled) ? s.dictDisabled : []),
  };
}

function dictEnabled(source) {
  return !dictPrefs().disabled.has(source || LOCAL_SOURCE);
}

function dictRank(source) {
  const i = dictPrefs().order.indexOf(source);
  return i < 0 ? 1000 : i;
}

function recordLabels(r) {
  return [...(r.tags || []), ...r.senses.flatMap((x) => x.pos || [])];
}

/** Entries whose every gloss is just a pointer to another word (Jitendex "⟶笑い"). */
function isRedirectOnly(e) {
  return e.senses.length > 0 && e.senses.every((x) => x.glosses.every((g) => /^\s*[⟶→]/.test(g)));
}

/** Group records into entries per dictionary + headword + reading, best dictionary first. */
function mergeEntries(records) {
  const map = new Map();
  for (const r of records) {
    const source = r.source || LOCAL_SOURCE;
    const key = `${source}|${r.term}|${r.reading}`;
    let e = map.get(key);
    if (!e) {
      e = { term: r.term, reading: r.reading, senses: [], score: r.score || 0, source };
      map.set(key, e);
    }
    e.score = Math.max(e.score, r.score || 0);
    for (const sense of r.senses) {
      const sig = sense.glosses.join('|');
      if (!e.senses.some((x) => x.glosses.join('|') === sig)) e.senses.push({ pos: sense.pos || [], glosses: sense.glosses });
    }
  }
  return [...map.values()].sort((x, y) => dictRank(x.source) - dictRank(y.source) || y.score - x.score);
}

/** Records for a term from enabled dictionaries; for a conjugation guess, only fitting parts of speech. */
async function recordsFor(term, type = null, index = 'term') {
  const recs = (await getByIndex(index, term)).filter((r) => dictEnabled(r.source));
  return type ? recs.filter((r) => posAllowsType(recordLabels(r), type)) : recs;
}

/**
 * Local entries for the clicked word, most likely first: the text as written
 * and kuromoji's base form, then conjugation guesses whose part of speech fits
 * (咲き → 咲く), then — only for kana text — matches by reading.
 */
async function localLookup({ base, surface }) {
  if (!localCount) return [];
  const text = surface || base || '';
  const plan = [];
  const push = (step) => {
    if (step.term && !plan.some((p) => p.term === step.term && p.index === step.index && p.type === step.type)) plan.push(step);
  };
  push({ term: surface, type: null, reasons: [], index: 'term' });
  push({ term: base, type: null, reasons: [], index: 'term' });
  for (const cand of deinflect(text)) {
    if (!cand.reasons.length) continue;
    for (const term of termsToTry(cand)) push({ term, type: cand.type, reasons: cand.reasons, index: 'term' });
  }
  // Homophones by reading only make sense for text written in kana.
  if (KANA_ONLY_TEXT.test(text)) {
    for (const t of [text, base, katakanaToHiragana(text), hiraganaToKatakana(text)]) push({ term: t, type: null, reasons: [], index: 'reading' });
  }
  const entries = [];
  const seen = new Set();
  for (const step of plan) {
    const recs = (await recordsFor(step.term, step.type, step.index)).filter((r) => !seen.has(r.id));
    recs.forEach((r) => seen.add(r.id));
    for (const e of mergeEntries(recs)) {
      if (step.reasons.length && e.term !== surface) e.deinflection = { from: text, reasons: step.reasons };
      entries.push(e);
    }
    if (entries.length >= MAX_ENTRIES * 2) break;
  }
  // Explain conjugated forms even when the base form was found directly (キモく → キモい).
  for (const e of entries) {
    if (e.deinflection || e.term === text) continue;
    const cand = deinflect(text).find((c) => c.reasons.length && termsToTry(c).includes(e.term));
    if (cand) e.deinflection = { from: text, reasons: cand.reasons };
  }
  return [...entries.filter((e) => !isRedirectOnly(e)), ...entries.filter(isRedirectOnly)].slice(0, MAX_ENTRIES * 2);
}

function buildProxyUrl(proxy, url) {
  if (!proxy) return '';
  return proxy.includes('{url}') ? proxy.replace('{url}', encodeURIComponent(url)) : proxy + encodeURIComponent(url);
}

async function fetchJsonWithTimeout(url, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function jishoLookup(word) {
  const url = `https://jisho.org/api/v1/search/words?keyword=${encodeURIComponent(word)}`;
  let json = null;
  try {
    json = await fetchJsonWithTimeout(url, 5000);
  } catch {
    const proxied = buildProxyUrl(app.settings.corsProxy, url);
    if (!proxied) throw new Error('Jisho blocked the request (CORS) and no proxy is configured.');
    json = await fetchJsonWithTimeout(proxied);
  }
  const data = Array.isArray(json?.data) ? json.data : [];
  const entries = data.map((d) => {
    const jp = (d.japanese && d.japanese[0]) || {};
    const senses = (d.senses || [])
      .filter((s) => (s.english_definitions || []).length && !(s.parts_of_speech || []).includes('Wikipedia definition'))
      .map((s) => ({ pos: s.parts_of_speech || [], glosses: s.english_definitions }));
    return { term: jp.word || jp.reading || d.slug, reading: jp.reading || jp.word || '', senses, score: d.is_common ? 100 : 0, source: 'jisho.org' };
  }).filter((e) => e.senses.length && e.term);
  const hira = katakanaToHiragana(word);
  const rank = (e) => (e.term === word ? 0 : (e.reading === hira || e.reading === word) ? 1 : 2);
  return entries.map((e, i) => ({ e, i })).sort((a, b) => rank(a.e) - rank(b.e) || a.i - b.i).map((x) => x.e).slice(0, MAX_ENTRIES);
}

/**
 * Look up a word: local IndexedDB first, then the online fallback.
 * @returns {Promise<{entries:Array<object>, source:string, error?:string}>}
 */
const LONGEST_MATCH_CHARS = 25;

/**
 * Nazeka/Yomitan-style longest match: the longest prefix of the text starting
 * at the hovered word that is a dictionary word, after deinflection, if longer
 * than the word itself. Clicking キモ in キモくなんか… finds キモい via キモく.
 */
async function longestMatch(following, minLength) {
  if (!localCount || !following) return [];
  const text = following.slice(0, LONGEST_MATCH_CHARS);
  for (let len = text.length; len > minLength; len--) {
    const prefix = text.slice(0, len);
    for (const cand of deinflect(prefix)) {
      for (const term of termsToTry(cand)) {
        if (!hasDictionaryTerm(term)) continue;
        const recs = await recordsFor(term, cand.type);
        if (recs.length) {
          return mergeEntries(recs).map((e) => ({
            ...e,
            matched: prefix,
            deinflection: cand.reasons.length ? { from: prefix, reasons: cand.reasons } : null,
          }));
        }
      }
    }
  }
  return [];
}

/**
 * Split text that isn't a dictionary word (e.g. the compound 悩み抜いて when
 * 悩み抜く is missing) into the longest dictionary words it contains, left to
 * right: 悩み + 抜いて→抜く. Single kana (particles, endings) are skipped.
 * @returns {Promise<Array<{text:string, entries:Array<object>}>>}
 */
async function splitWords(text) {
  if (!localCount || !text) return [];
  const out = [];
  let pos = 0;
  while (pos < text.length) {
    const rest = text.slice(pos, pos + LONGEST_MATCH_CHARS);
    let found = null;
    for (let len = rest.length; len >= 1 && !found; len--) {
      const prefix = rest.slice(0, len);
      if (len === 1 && KANA_ONLY_TEXT.test(prefix)) break;
      for (const cand of deinflect(prefix)) {
        for (const term of termsToTry(cand)) {
          if (!hasDictionaryTerm(term)) continue;
          const recs = await recordsFor(term, cand.type);
          if (!recs.length) continue;
          found = {
            text: prefix,
            entries: mergeEntries(recs).map((e) => ({
              ...e,
              deinflection: cand.reasons.length ? { from: prefix, reasons: cand.reasons } : null,
            })),
          };
          break;
        }
        if (found) break;
      }
    }
    if (found) {
      out.push(found);
      pos += found.text.length;
    } else {
      pos += 1;
    }
  }
  return out;
}

/** Entries for the dictionary words inside a word missing from the dictionaries. */
async function partEntries(text) {
  const parts = await splitWords(text);
  if (parts.length < 2) return [];
  const entries = [];
  for (const part of parts) {
    for (const e of part.entries.slice(0, 3)) entries.push({ ...e, partOf: text, partText: part.text });
  }
  return entries;
}

export async function lookup({ base, surface, reading, following, exact = false, parts: allowParts = !exact, name = false }) {
  const prefs = dictPrefs();
  const key = [base, surface, reading, following ? following.slice(0, LONGEST_MATCH_CHARS) : '', exact ? 'x' : '', allowParts ? 'p' : '', name ? 'n' : '', prefs.order.join(','), [...prefs.disabled].join(',')].join('#');
  if (lookupCache.has(key)) return lookupCache.get(key);
  let result = { entries: [], source: '' };
  try {
    const longer = await longestMatch(following, (surface || base || '').length);
    const local = await localLookup({ base, surface });
    const seen = new Set(longer.map((e) => `${e.source}|${e.term}|${e.reading}`));
    const entries = [...longer, ...local.filter((e) => !seen.has(`${e.source}|${e.term}|${e.reading}`))];
    // Name entries come last for words and first for names (stable sort).
    if (nameSources.size) {
      const rank = (e) => (nameSources.has(e.source) ? 1 : 0) ^ (name ? 1 : 0);
      entries.sort((x, y) => rank(x) - rank(y));
    }
    if (entries.length) result = { entries, source: 'Local dictionary' };
  } catch (err) {
    console.warn('Local lookup failed', err);
  }
  // Not in the dictionaries: offer the words it is made of (悩み抜く → 悩み, 抜く).
  let parts = [];
  if (!result.entries.length && allowParts) {
    try {
      parts = await partEntries(surface || base);
    } catch (err) {
      console.warn('Splitting into words failed', err);
    }
  }
  if (!result.entries.length && app.settings.onlineFallback) {
    try {
      let online = await jishoLookup(base || surface);
      if (!online.length && surface && surface !== base) online = await jishoLookup(surface);
      if (exact || parts.length) {
        // Jisho search returns the words inside a phrase; only an exact match is the phrase itself.
        const wanted = new Set([base, surface, base && katakanaToHiragana(base)].filter(Boolean));
        online = online.filter((e) => wanted.has(e.term) || wanted.has(e.reading));
      }
      if (online.length || !parts.length) result = { entries: online, source: 'jisho.org' };
    } catch (err) {
      if (!parts.length) {
        result = { entries: [], source: 'jisho.org', error: `Online lookup failed: ${err.message}` };
        return result; // don't cache failures
      }
    }
  }
  if (!result.entries.length && parts.length) result = { entries: parts, source: 'Local dictionary' };
  lookupCache.set(key, result);
  if (lookupCache.size > 500) lookupCache.delete(lookupCache.keys().next().value);
  return result;
}

/* ------------------------------------------------------------------------ */
/* Popup                                                                     */
/* ------------------------------------------------------------------------ */

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'value') node.value = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k in node && typeof v !== 'string') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) if (c != null) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  return node;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Normalise a sense selection (Set of indices, array, 'all' or a single index) to sorted indices. */
function selectedIndices(entry, selection) {
  if (!entry) return [];
  if (selection === 'all') return entry.senses.map((_, i) => i);
  const set = selection instanceof Set ? selection : new Set([].concat(selection ?? 0));
  return entry.senses.map((_, i) => i).filter((i) => set.has(i));
}

/** HTML for the definition field: reading + the selected senses, in dictionary order. */
export function buildDefinitionHtml(entry, selection) {
  if (!entry) return '';
  const senses = selectedIndices(entry, selection).map((i) => entry.senses[i]);
  const body = senses.map((s, i) => {
    const num = senses.length > 1 ? `${i + 1}. ` : '';
    const pos = s.pos && s.pos.length ? `<i>(${escapeHtml(s.pos.join(', '))})</i> ` : '';
    return `${num}${pos}${escapeHtml(s.glosses.join('; '))}`;
  }).join('<br>');
  const reading = entry.reading && entry.reading !== entry.term ? `${escapeHtml(entry.reading)}<br>` : '';
  return reading + body;
}

/** HTML for the sentence field with the target surface bolded. */
export function buildSentenceHtml(sentence, surface, at = -1) {
  const text = String(sentence || '');
  const target = String(surface || '');
  if (!target) return escapeHtml(text);
  // Bold the occurrence that was clicked (the same word can appear twice).
  const idx = at >= 0 && text.slice(at, at + target.length) === target ? at : text.indexOf(target);
  if (idx < 0) return escapeHtml(text);
  return `${escapeHtml(text.slice(0, idx))}<b>${escapeHtml(target)}</b>${escapeHtml(text.slice(idx + target.length))}`;
}

/** The mined sentence as HTML with the word bolded where it was clicked. */
function sentenceHtml() {
  const q = popupState.query;
  return buildSentenceHtml(currentSentence(), highlightText(), q && Number.isFinite(q.offset) ? q.offset : -1);
}

/** Text to bold in the sentence: the whole matched phrase for longest-match entries. */
function highlightText() {
  const q = popupState.query;
  const entry = popupState.entries[popupState.entryIdx];
  return (entry && (entry.matched || entry.partText)) || q.surface;
}

/* ---- "My definition" entries for custom phrases ---- */

function makeCustomEntry(text, saved, reading) {
  return {
    custom: true,
    term: text,
    reading: (saved && saved.reading) || '',
    readingEdited: !!(saved && saved.reading),
    definition: (saved && saved.definition) || '',
    definitionEdited: !!(saved && saved.definition),
    fallbackReading: reading || '',
    senses: [],
    parts: null,
  };
}

function customDefinitionHtml(text) {
  return escapeHtml(text.trim()).replace(/\r?\n/g, '<br>');
}

/** Definition text generated from the ticked senses of the phrase's words. */
function definitionFromParts(entry) {
  return (entry.parts || [])
    .map((part) => {
      const glosses = part.senses.filter((_, i) => part.checked.has(i)).map((sense) => sense.glosses.join(', '));
      return glosses.length ? `${part.term}: ${glosses.join('; ')}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Split the phrase into its words (tokenizer) and look each one up. */
async function loadParts(entry) {
  let analysis = null;
  try {
    // Split into the underlying words: don't merge the phrase back into itself.
    analysis = await analyzeSentenceAsync(entry.term, app.knownWords, { noPhrases: true });
  } catch {
    entry.parts = [];
    return;
  }
  if (!entry.readingEdited) {
    entry.reading = analysis.tokens.map((t) => t.reading || katakanaToHiragana(t.surface)).join('');
  }
  const words = [];
  const single = analysis.tokens.filter((t) => t.isContent).length === 1;
  for (const t of analysis.tokens) {
    // The phrase itself isn't one of its parts — unless it is a single word
    // missing from the dictionaries (悩み抜く), which is then split up.
    if (!t.isContent || (t.base === entry.term && !single) || words.some((w) => w.base === t.base)) continue;
    words.push(t);
  }
  const parts = [];
  for (const t of words.slice(0, 8)) {
    try {
      const res = await lookup({ base: t.base, surface: t.surface, reading: t.reading, exact: true, parts: true });
      // A word missing from the dictionaries comes back as its parts: one entry each.
      const picks = res.entries[0] && res.entries[0].partOf
        ? res.entries.filter((e, i, all) => all.findIndex((x) => x.partText === e.partText) === i)
        : res.entries.slice(0, 1);
      for (const e of picks) {
        if (e && !parts.some((x) => x.term === e.term)) parts.push({ term: e.term, reading: e.reading, senses: e.senses.slice(0, 3), checked: new Set([0]) });
      }
    } catch { /* skip */ }
  }
  entry.parts = parts;
  if (!entry.definitionEdited) entry.definition = definitionFromParts(entry);
}

/** Editor for a custom phrase: reading, definition, and the words it's built from. */
function renderCustomEntry(entry, onChange) {
  const box = el('div', { class: 'dp-custom' });
  const reading = el('input', {
    type: 'text',
    class: 'dp-custom-reading',
    lang: 'ja',
    value: entry.reading || entry.fallbackReading,
    placeholder: 'Reading (kana)',
    oninput: () => { entry.reading = reading.value; entry.readingEdited = true; },
  });
  const def = el('textarea', {
    class: 'dp-custom-def',
    rows: 3,
    placeholder: 'My definition — write one, or tick senses of the words below',
    value: entry.definition,
    oninput: () => { entry.definition = def.value; entry.definitionEdited = true; onChange(); },
  });
  const partsBox = el('div', { class: 'dp-parts' });
  const fillParts = () => {
    partsBox.textContent = '';
    if (!entry.parts) {
      partsBox.appendChild(el('p', { class: 'dp-msg', text: 'Looking up the words in this phrase…' }));
      return;
    }
    if (!entry.parts.length) {
      partsBox.appendChild(el('p', { class: 'dp-msg', text: 'No dictionary entries for the words in this phrase.' }));
      return;
    }
    partsBox.appendChild(el('div', { class: 'dp-parts-title', text: 'Built from' }));
    for (const part of entry.parts) {
      const list = el('ul', { class: 'dp-senses' });
      part.senses.forEach((sense, i) => {
        const cb = el('input', {
          type: 'checkbox',
          checked: part.checked.has(i),
          onchange: () => {
            if (cb.checked) part.checked.add(i);
            else part.checked.delete(i);
            if (!entry.definitionEdited) {
              entry.definition = definitionFromParts(entry);
              def.value = entry.definition;
            }
            onChange();
          },
        });
        list.appendChild(el('li', {}, el('label', { class: 'dp-sense' }, [cb, el('span', { text: sense.glosses.join('; ') })])));
      });
      partsBox.appendChild(el('div', { class: 'dp-part' }, [
        el('div', { class: 'dp-part-word', lang: 'ja', text: part.reading && part.reading !== part.term ? `${part.term}【${part.reading}】` : part.term }),
        list,
      ]));
    }
  };
  fillParts();
  if (!entry.parts) {
    const reqId = popupState.requestId;
    loadParts(entry).then(() => {
      if (reqId !== popupState.requestId || !box.isConnected) return;
      if (!entry.readingEdited) reading.value = entry.reading;
      if (!entry.definitionEdited) def.value = entry.definition;
      fillParts();
      onChange();
      positionPopup();
    });
  }
  box.append(
    el('label', { class: 'dp-custom-label', text: 'Reading' }), reading,
    el('label', { class: 'dp-custom-label', text: 'My definition' }), def,
    partsBox,
  );
  return box;
}

function currentPayload() {
  const q = popupState.query;
  const entry = popupState.entries[popupState.entryIdx];
  if (entry && entry.custom) {
    return {
      word: entry.term,
      base: entry.term,
      reading: (entry.reading || entry.fallbackReading || '').trim(),
      definition: customDefinitionHtml(entry.definition || ''),
      sentence: sentenceHtml(),
    };
  }
  const word = entry ? entry.term : (q.base || q.surface);
  return {
    word,
    base: entry && (entry.matched || entry.partOf) ? entry.term : q.base,
    reading: entry ? entry.reading : (q.reading || ''),
    definition: buildDefinitionHtml(entry, popupState.selected),
    sentence: sentenceHtml(),
  };
}

/** The context sentence to mine: the user's edit if any, else the original. */
/** Whether the popup's sentence is shown highlighted as 2T (two unknown words). */
function sentenceIs2T(q, anchor) {
  if (!q || !q.sentence) return false;
  if (anchor && anchor.isConnected) {
    // 1T/2T is per clause: only the clause the word is in counts.
    if (anchor.closest('[data-sentence], .textLayer, .epub-chapter')) return !!anchor.closest('.sent-2t');
  }
  for (const n of document.querySelectorAll('.sent-2t[data-sentence]')) if (n.dataset.sentence === q.sentence) return true;
  return false;
}

/** One line under the buttons saying whether this card counts as 1T or 2T. */
function capTierNote(cap) {
  if (!capLimits().twoT) return null;
  const text = cap.tier === '2T'
    ? (cap.pairStart ? 'Counts as 2T once you also mine the other word (1T limit is full).' : 'Counts as 2T: this clause of the sentence already has a card today.')
    : 'Counts as 1T.';
  return el('p', { class: `dp-tier muted small tier-${cap.tier.toLowerCase()}`, text });
}

function currentSentence() {
  return popupState.sentence ?? (popupState.query && popupState.query.sentence) ?? '';
}

function fillSentence(box, sentence, surface) {
  box.textContent = '';
  const at = popupState.query && Number.isFinite(popupState.query.offset) ? popupState.query.offset : -1;
  const idx = !surface ? -1 : (at >= 0 && sentence.slice(at, at + surface.length) === surface ? at : sentence.indexOf(surface));
  if (idx < 0) { box.textContent = sentence; return; }
  box.append(sentence.slice(0, idx), el('b', { text: surface }), sentence.slice(idx + surface.length));
}

/**
 * Context sentence with an Edit button. Edits (trim, add context, fix hooker
 * noise) are used for Send to Anki / Queue CSV; the target stays bolded if present.
 */
function renderSentence(surface) {
  const wrap = el('div', { class: 'dp-sentence-wrap' });
  const view = el('div', { class: 'dp-sentence', lang: 'ja' });
  fillSentence(view, currentSentence(), surface);
  const edited = popupState.sentence != null && popupState.sentence !== popupState.query.sentence;
  const editor = el('textarea', { class: 'dp-sentence-edit', lang: 'ja', rows: 3, hidden: true, 'aria-label': 'Context sentence' });
  const editBtn = el('button', { type: 'button', class: 'dp-sentence-btn dp-edit-btn', text: edited ? '✎ Edited' : '✎ Edit', title: `Edit the context sentence for this card${shortcutHint('edit')}` });
  const doneBtn = el('button', { type: 'button', class: 'dp-sentence-btn', text: 'Done', hidden: true });
  const resetBtn = el('button', { type: 'button', class: 'dp-sentence-btn', text: 'Reset', hidden: !edited, title: 'Back to the original sentence' });
  const missing = el('span', { class: 'dp-sentence-warn', text: `「${surface}」 isn't in the sentence, so nothing will be bolded.`, hidden: true });
  const checkMissing = (text) => { missing.hidden = !surface || text.includes(surface); };
  const open = () => {
    editor.value = currentSentence();
    view.hidden = true;
    editor.hidden = false;
    editBtn.hidden = true;
    doneBtn.hidden = false;
    editor.focus();
    positionPopup();
  };
  const close = () => {
    const text = editor.value.replace(/\s*\n\s*/g, '').trim();
    popupState.sentence = text === popupState.query.sentence ? null : text;
    fillSentence(view, currentSentence(), surface);
    view.hidden = false;
    editor.hidden = true;
    editBtn.hidden = false;
    doneBtn.hidden = true;
    const isEdited = popupState.sentence != null;
    editBtn.textContent = isEdited ? '✎ Edited' : '✎ Edit';
    resetBtn.hidden = !isEdited;
    checkMissing(currentSentence());
    positionPopup();
  };
  editBtn.addEventListener('click', open);
  view.addEventListener('dblclick', open);
  doneBtn.addEventListener('click', close);
  resetBtn.addEventListener('click', () => { popupState.sentence = null; editor.value = popupState.query.sentence; close(); });
  editor.addEventListener('input', () => {
    popupState.sentence = editor.value.replace(/\s*\n\s*/g, '').trim();
    checkMissing(editor.value);
  });
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); close(); }
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  });
  checkMissing(currentSentence());
  wrap.append(view, editor, el('div', { class: 'dp-sentence-tools' }, [missing, resetBtn, doneBtn, editBtn]));
  return wrap;
}

/** Dictionaries that returned entries for this lookup, in priority order. */
function entrySources() {
  return [...new Set(popupState.entries.filter((e) => !e.custom).map((e) => e.source))];
}

function isVisibleEntry(e) {
  return e.custom || popupState.dictFilter === 'all' || e.source === popupState.dictFilter || entrySources().length < 2;
}

function firstVisibleIndex() {
  const i = popupState.entries.findIndex(isVisibleEntry);
  return i < 0 ? 0 : i;
}

function shortDictName(name) {
  const short = String(name).replace(/\s*\[[^\]]*\]\s*/g, ' ').trim() || String(name);
  return short.length > 22 ? `${short.slice(0, 21)}…` : short;
}

function selectEntry(i) {
  popupState.entryIdx = i;
  popupState.selected = new Set([0]);
}

/** Checkbox list of senses; any combination can be selected. */
function renderSenses(entry, onSelectionChange) {
  const list = el('ul', { class: 'dp-senses' });
  const boxes = [];
  let allBox = null;
  const sync = () => {
    const n = popupState.selected.size;
    if (allBox) {
      allBox.checked = n === entry.senses.length;
      allBox.indeterminate = n > 0 && n < entry.senses.length;
    }
    onSelectionChange(n);
  };
  if (entry.senses.length > 1) {
    allBox = el('input', {
      type: 'checkbox',
      onchange: () => {
        popupState.selected = allBox.checked ? new Set(entry.senses.map((_, i) => i)) : new Set();
        boxes.forEach((b, i) => { b.checked = popupState.selected.has(i); });
        sync();
      },
    });
    list.appendChild(el('li', {}, el('label', { class: 'dp-sense dp-sense-all' }, [allBox, el('span', { text: 'All senses' })])));
  }
  entry.senses.forEach((s, i) => {
    const box = el('input', {
      type: 'checkbox',
      checked: popupState.selected.has(i),
      onchange: () => {
        if (box.checked) popupState.selected.add(i);
        else popupState.selected.delete(i);
        sync();
      },
    });
    boxes.push(box);
    list.appendChild(el('li', {}, el('label', { class: 'dp-sense' }, [
      box,
      el('span', {}, [
        entry.senses.length > 1 ? `${i + 1}. ` : '',
        s.pos && s.pos.length ? el('span', { class: 'dp-pos' }, s.pos.slice(0, 4).map((t) => el('span', { class: 'tag', text: t }))) : null,
        s.glosses.join('; '),
      ]),
    ])));
  });
  return { list, sync };
}

/* ---- Mark known ---- */

/** Spellings to mark for the current entry/query (dictionary form + what was clicked). */
function knownForms(q, entry) {
  if (entry && entry.custom) return [entry.term];
  // A part of a missing compound: the button is about the compound itself.
  if (entry && entry.partOf) return [q.base || q.surface];
  return [...new Set([entry && entry.term, q.base].filter(Boolean))];
}

/**
 * Whether the word is currently shown as unknown (underlined). Uses the
 * clicked token when the entry is that word, so non-content words (particles,
 * grammar) count as "not underlined" too.
 */
function isShownUnknown(forms) {
  const a = popupState.anchor;
  if (a && a.isConnected && forms.some((f) => f === a.dataset.base || f === a.dataset.surface)) {
    return a.classList.contains('tok-unknown');
  }
  return !forms.some((f) => app.knownWords.has(f));
}

/**
 * Forms to mark: the entry, plus — for a selection or custom phrase that is
 * really one word (悩み抜い) — that word's dictionary form, so the underline
 * changes too.
 */
async function markForms(q, entry, forms) {
  if (!(q.selection || (entry && entry.custom))) return forms;
  try {
    const analysis = await analyzeSentenceAsync(forms[0], app.knownWords, { noPhrases: true });
    const content = analysis.tokens.filter((t) => t.isContent);
    if (content.length === 1) return [...new Set([...forms, content[0].base])];
  } catch { /* keep forms */ }
  return forms;
}

const NAME_TEXT = /^[\p{Script=Han}々〆ヶァ-ヺー・]{1,12}$/u;

/** "Not a name" on a name; "This is a name" on an underlined kanji/katakana word or a selection. */
function renderNameButton(q) {
  const a = popupState.anchor;
  const onToken = a && a.isConnected && !q.selection;
  if (onToken && a.classList.contains('tok-name')) {
    const text = a.dataset.surface || a.textContent;
    return el('button', {
      type: 'button',
      class: 'btn btn-ghost dp-phrase-btn dp-not-name',
      text: 'Not a name',
      title: 'Stop treating this as a name (undo in Settings → Dictionary → Your names)',
      onclick: () => {
        setIsName(text, false);
        app.toast(`「${text}」 is no longer treated as a name.`);
        hidePopup();
      },
    });
  }
  const text = q.selection ? (q.surface || q.base || '') : (onToken ? (a.dataset.surface || a.textContent) : '');
  if (!NAME_TEXT.test(text)) return null;
  if (onToken && !a.classList.contains('tok-unknown')) return null;
  return el('button', {
    type: 'button',
    class: 'btn btn-ghost dp-phrase-btn dp-is-name',
    text: 'This is a name',
    title: 'Treat this as a name: never underlined or counted (undo in Settings → Dictionary → Your names)',
    onclick: () => {
      setIsName(text, true);
      app.toast(`「${text}」 is now treated as a name.`, 'success');
      hidePopup();
    },
  });
}

/** "Mark known" for underlined words, "Make unknown" for everything else. */
function renderMarkKnownButton(q, entry) {
  const forms = knownForms(q, entry);
  if (!forms.length) return null;
  if (isShownUnknown(forms)) {
    return el('button', {
      type: 'button',
      class: 'btn btn-ghost dp-phrase-btn dp-mark-known',
      text: 'Mark known',
      title: 'Treat this word as known, even though it is not in your Known Words Source decks',
      onclick: async () => {
        addLocalKnown(...await markForms(q, entry, forms));
        app.toast(`Marked 「${forms[0]}」 as known.`, 'success');
        hidePopup();
      },
    });
  }
  return el('button', {
    type: 'button',
    class: 'btn btn-ghost dp-phrase-btn dp-mark-unknown',
    text: 'Make unknown',
    title: 'Underline this word as unknown, even if it is in your Known Words Source decks or is normally skipped',
    onclick: async () => {
      markUnknown(...await markForms(q, entry, forms));
      app.toast(`「${forms[0]}」 is now treated as unknown.`);
      hidePopup();
    },
  });
}

/** After mining a phrase, mark its words known if the option is on. */
async function markPhraseWordsAfterMining(text) {
  if (!text || app.settings.markPhraseWordsOnMine === false) return;
  const words = await wordsFor(text);
  if (words.length) addLocalKnown(...words);
}

/** Whether the popup is about several words (a selection, a phrase or a longer match). */
function multiWordText(q, entry) {
  if (entry && entry.custom) return entry.term;
  if (entry && entry.matched && entry.matched.length > (q.surface || '').length) return entry.matched;
  if (q.selection || q.phrase) return q.base || q.surface;
  return '';
}

/** Content words inside a phrase (the phrase itself is not merged back). */
async function phraseWords(text) {
  try {
    const analysis = await analyzeSentenceAsync(text, app.knownWords, { noPhrases: true });
    const words = [...new Set(analysis.tokens.filter((t) => t.isContent && t.base !== text).map((t) => t.base))];
    // A single (conjugated) word isn't a phrase: "Mark known" already covers it.
    return words.length >= 2 ? words : [];
  } catch {
    return [];
  }
}

function wordsFor(text) {
  if (popupState.phraseWords && popupState.phraseWords.text === text) return popupState.phraseWords.promise;
  const promise = phraseWords(text);
  popupState.phraseWords = { text, promise };
  return promise;
}

/** Chips for the words inside a phrase; tap one to mark/unmark it known. */
function renderPhraseWords(text) {
  const box = el('div', { class: 'dp-words', hidden: true }, el('span', { class: 'dp-words-title', text: 'Words in this phrase' }));
  const chips = el('div', { class: 'dp-words-chips' });
  box.appendChild(chips);
  const paint = (chip, word) => {
    const known = app.knownWords.has(word);
    chip.classList.toggle('known', known);
    chip.title = known ? 'Known — tap to make unknown' : 'Unknown — tap to mark known';
  };
  wordsFor(text).then((words) => {
    chips.textContent = '';
    if (!words.length) return;
    box.hidden = false;
    const all = [];
    for (const w of words) {
      const chip = el('button', { type: 'button', class: 'dp-word-chip', lang: 'ja', text: w });
      chip.addEventListener('click', () => {
        if (app.knownWords.has(w)) markUnknown(w); else addLocalKnown(w);
        paint(chip, w);
      });
      paint(chip, w);
      all.push([chip, w]);
      chips.appendChild(chip);
    }
    chips.appendChild(el('button', {
      type: 'button',
      class: 'dp-words-all',
      text: 'Mark all known',
      onclick: () => {
        addLocalKnown(...words);
        for (const [chip, w] of all) paint(chip, w);
      },
    }));
    positionPopup();
  });
  return box;
}

function renderPhraseButtons(q) {
  const text = q.base || q.surface;
  const entry = popupState.entries[popupState.entryIdx];
  const custom = entry && entry.custom ? entry : null;
  const buttons = [];
  const fields = () => ({
    text,
    reading: custom ? (custom.reading || custom.fallbackReading || '') : '',
    definition: custom ? (custom.definition || '') : '',
  });
  if (isCustomPhrase(text)) {
    if (custom) {
      buttons.push(el('button', {
        type: 'button',
        class: 'btn btn-ghost dp-phrase-btn',
        text: 'Save definition',
        title: 'Keep this reading and definition for the phrase',
        onclick: async () => {
          await saveCustomPhrase(fields());
          custom.readingEdited = true;
          custom.definitionEdited = true;
          app.toast(`Saved the definition of 「${text}」.`, 'success');
        },
      }));
    }
    buttons.push(el('button', {
      type: 'button',
      class: 'btn btn-ghost dp-phrase-btn',
      text: 'Remove phrase',
      title: 'Stop treating this text as one phrase',
      onclick: async () => {
        await removeCustomPhrase(text);
        app.toast(`「${text}」 is no longer treated as a phrase.`);
        hidePopup();
      },
    }));
  } else if (q.selection || custom) {
    buttons.push(el('button', {
      type: 'button',
      class: 'btn btn-ghost dp-phrase-btn',
      text: 'Save as phrase',
      title: 'Treat this text as one word from now on (underlined, looked up and mined as a unit), with this reading and definition',
      onclick: async () => {
        try {
          const saved = await saveCustomPhrase(fields());
          app.toast(`Saved 「${saved}」 as a phrase.`, 'success');
          hidePopup();
        } catch (err) {
          app.toast(err.message, 'error');
        }
      },
    }));
  }
  return buttons;
}

function renderPopup() {
  const p = ui.popup;
  const q = popupState.query;
  p.textContent = '';
  const entry = popupState.entries[popupState.entryIdx];
  const known = app.knownWords.has(q.base) || (entry && app.knownWords.has(entry.term));

  const title = el('div', {}, [
    el('div', { class: 'dp-word', lang: 'ja', text: entry ? entry.term : (q.base || q.surface) }),
    (entry && !entry.custom && entry.reading && entry.reading !== entry.term) || (!entry && q.reading && q.reading !== q.base)
      ? el('div', { class: 'dp-reading', lang: 'ja', text: entry ? entry.reading : q.reading }) : null,
    entry && entry.partOf
      ? el('div', { class: 'dp-deinflect dp-part-note', lang: 'ja', text: `「${entry.partOf}」 isn't in your dictionaries · part: ${entry.partText}${entry.partText !== entry.term ? ` → ${entry.term}` : ''}` })
      : null,
    entry && entry.deinflection && !entry.partOf
      ? el('div', { class: 'dp-deinflect', lang: 'ja', text: `${entry.deinflection.from} → ${entry.term} · ${entry.deinflection.reasons.join(' · ')}` })
      : null,
    el('div', { class: 'dp-source' }, [
      entry && entry.custom ? 'My phrases' : ((entry && entry.source) || popupState.source || ''),
      known ? el('span', { class: 'tag good dp-known', text: 'known' }) : null,
      entry && nameSources.has(entry.source) ? el('span', { class: 'tag dp-name-tag', text: 'name' }) : null,
    ]),
  ]);
  p.appendChild(el('div', { class: 'dp-head' }, [
    title,
    el('button', { type: 'button', class: 'icon-btn dp-close', title: 'Close', 'aria-label': 'Close', text: '✕', onclick: hidePopup }),
  ]));

  let senses = null;
  if (popupState.loading) {
    p.appendChild(el('div', { class: 'dp-msg', text: 'Looking up…' }));
  } else if (!entry) {
    p.appendChild(el('div', { class: 'dp-msg', text: popupState.error || `No dictionary entry found for 「${q.base || q.surface}」.` }));
  } else {
    const sources = entrySources();
    if (sources.length > 1) {
      const chip = (value, label) => el('button', {
        type: 'button',
        class: 'dp-dict-chip',
        'aria-pressed': String(popupState.dictFilter === value),
        title: value === 'all' ? 'Show entries from every dictionary' : value,
        text: label,
        onclick: () => {
          popupState.dictFilter = value;
          app.settings.lastDict = value;
          app.saveSettings();
          selectEntry(firstVisibleIndex());
          renderPopup();
        },
      });
      p.appendChild(el('div', { class: 'dp-dicts' }, [...sources.map((src) => chip(src, shortDictName(src))), chip('all', 'All')]));
    }
    const shown = popupState.entries.map((e, i) => [e, i]).filter(([e]) => isVisibleEntry(e));
    if (shown.length > 1) {
      p.appendChild(el('div', { class: 'dp-entries' }, shown.map(([e, i]) => el('button', {
        type: 'button',
        class: e.custom ? 'btn dp-entry-btn dp-entry-custom' : (e.matched ? 'btn dp-entry-btn dp-entry-phrase' : 'btn dp-entry-btn'),
        'aria-pressed': String(i === popupState.entryIdx),
        title: e.custom ? 'Your own definition for this phrase' : (e.matched ? 'Longer match starting at this word' : ''),
        text: (e.custom ? 'My definition' : (e.reading && e.reading !== e.term ? `${e.term}【${e.reading}】` : e.term))
          + (!e.custom && popupState.dictFilter === 'all' && sources.length > 1 ? ` · ${shortDictName(e.source)}` : ''),
        onclick: () => { selectEntry(i); renderPopup(); },
      }))));
    }
    if (entry.custom) {
      const sync = () => {
        const empty = !(entry.definition || '').trim();
        sendBtn.disabled = empty;
        csvBtn.disabled = empty;
        hint.textContent = 'Write or pick a definition.';
        hint.hidden = !empty;
      };
      p.appendChild(renderCustomEntry(entry, sync));
      senses = { sync };
    } else {
      senses = renderSenses(entry, (count) => {
        const none = count === 0;
        sendBtn.disabled = none;
        csvBtn.disabled = none;
        hint.textContent = 'Select at least one definition.';
        hint.hidden = !none;
      });
      p.appendChild(senses.list);
    }
  }

  if (q.sentence) p.appendChild(renderSentence(highlightText()));

  const cap = capStatus(sentenceHtml(), sentenceIs2T(q, popupState.anchor), highlightText());
  const reached = cap.reached;
  const sendBtn = el('button', {
    type: 'button',
    class: reached ? 'btn muted-cap' : 'btn btn-primary',
    text: reached ? `${cap.tier} limit reached · Send anyway` : 'Send to Anki',
    title: (reached ? `Today's ${cap.tier} limit is reached` : `Add a note via AnkiConnect (counts as ${cap.tier})`) + shortcutHint('send'),
    disabled: popupState.loading,
    onclick: async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      const payload = currentPayload();
      try {
        await addMinedNote(payload);
        await markPhraseWordsAfterMining(multiText);
        app.toast(`Added 「${payload.word}」 to Anki.`, 'success');
        hidePopup();
      } catch (err) {
        app.toast(err.message, 'error');
        btn.disabled = false;
      }
    },
  });
  const csvBtn = el('button', {
    type: 'button',
    class: 'btn',
    text: 'Queue CSV',
    title: `Add to the offline CSV queue (Triage view → Download)${shortcutHint('queue')}`,
    disabled: popupState.loading,
    onclick: () => {
      const payload = currentPayload();
      try {
        const n = queueCsv(payload);
        markPhraseWordsAfterMining(multiText);
        app.toast(`Queued 「${payload.word}」 for CSV (${n} in queue).`, 'success');
        hidePopup();
      } catch (err) {
        app.toast(err.message, 'error');
      }
    },
  });
  const multiText = popupState.loading ? '' : multiWordText(q, entry);
  if (multiText) {
    const wordsBox = renderPhraseWords(multiText);
    p.appendChild(wordsBox);
    wordsBox.appendChild(el('label', { class: 'check dp-mark-parts' }, [
      el('input', {
        type: 'checkbox',
        checked: app.settings.markPhraseWordsOnMine !== false,
        onchange: (e) => { app.settings.markPhraseWordsOnMine = e.target.checked; app.saveSettings(); },
      }),
      el('span', { text: 'Also mark its words as known when mining' }),
    ]));
  }
  const hint = el('p', { class: 'dp-hint', text: 'Select at least one definition.', hidden: true });
  p.appendChild(hint);
  p.appendChild(el('div', { class: 'dp-actions' }, [sendBtn, csvBtn]));
  const tierNote = q.sentence && !popupState.loading ? capTierNote(cap) : null;
  if (tierNote) p.appendChild(tierNote);
  const extraBtns = popupState.loading ? [] : [renderNameButton(q), renderMarkKnownButton(q, entry), ...renderPhraseButtons(q)].filter(Boolean);
  if (extraBtns.length) p.appendChild(el('div', { class: 'dp-extra' }, extraBtns));
  if (senses) senses.sync();
  positionPopup();
}

function positionPopup() {
  const p = ui.popup;
  const anchor = popupState.anchor;
  if (p.hidden) return;
  const vv = window.visualViewport;
  const vw = vv ? vv.width : window.innerWidth;
  const vh = vv ? vv.height : window.innerHeight;
  const ox = vv ? vv.offsetLeft : 0;
  const oy = vv ? vv.offsetTop : 0;
  const margin = 8;
  const rect = anchor && anchor.isConnected ? anchor.getBoundingClientRect() : popupState.rect;
  if (!rect) return;
  popupState.rect = rect;
  const w = p.offsetWidth;
  const h = p.offsetHeight;
  // Vertical text (PDF tategaki): open beside the column, preferring the
  // right side (already-read columns) so the rest of the column stays visible.
  const vertical = (anchor && anchor.isConnected && anchor.closest('.pdf-vert, .epub-vertical'))
    || (!anchor && rect.height > 1.5 * rect.width && rect.height > 30);
  if (vertical) {
    const right = rect.right + 8;
    const leftSide = rect.left - 8 - w;
    let x = null;
    if (right + w <= ox + vw - margin) x = right;
    else if (leftSide >= ox + margin) x = leftSide;
    if (x !== null) {
      const y = Math.max(oy + margin, Math.min(rect.top, oy + vh - h - margin));
      p.style.left = `${Math.round(x)}px`;
      p.style.top = `${Math.round(y)}px`;
      return;
    }
  }
  let left = rect.left + rect.width / 2 - w / 2;
  left = Math.max(ox + margin, Math.min(left, ox + vw - w - margin));
  const below = rect.bottom + 8;
  const above = rect.top - 8 - h;
  let top;
  if (below + h <= oy + vh - margin) top = below;
  else if (above >= oy + margin) top = above;
  else top = Math.max(oy + margin, oy + vh - h - margin);
  p.style.left = `${Math.round(left)}px`;
  p.style.top = `${Math.round(top)}px`;
}

/**
 * Open the popup for a word.
 * @param {{base:string, surface:string, reading?:string, sentence?:string}} query
 * @param {Element} [anchor]
 */
export async function showPopup(query, anchor, rect) {
  const reqId = ++popupState.requestId;
  if (popupState.anchor && popupState.anchor !== anchor) popupState.anchor.classList.remove('tok-active');
  Object.assign(popupState, {
    query,
    anchor: anchor || null,
    rect: anchor ? anchor.getBoundingClientRect() : (rect || null),
    entries: [],
    entryIdx: 0,
    selected: new Set([0]),
    phraseWords: null,
    dictFilter: 'all',
    sentence: null,
    loading: true,
    error: '',
    source: '',
  });
  if (anchor) anchor.classList.add('tok-active');
  ui.popup.hidden = false;
  renderPopup();
  const isPhraseQuery = !!(query.selection || query.phrase);
  const res = await lookup({ ...query, exact: isPhraseQuery });
  if (reqId !== popupState.requestId) return;
  let entries = res.entries;
  const text = query.base || query.surface;
  const saved = getCustomPhrase(text);
  // Phrases made of several words, and words missing from the dictionaries
  // (悩み抜く, shown as its parts), have no entry of their own: offer "My definition".
  const missing = !query.selection && !query.phrase && (!entries.length || entries.every((e) => e.partOf));
  if (saved || query.selection || (query.phrase && !entries.length) || missing) {
    const custom = makeCustomEntry(text, saved, query.reading);
    entries = (saved && saved.definition) || missing ? [custom, ...entries] : [...entries, custom];
  }
  Object.assign(popupState, { entries, source: res.source, error: res.error || '', loading: false });
  // Start with the dictionary chosen last time if it has results, else the highest-priority one.
  const sources = entrySources();
  const last = app.settings.lastDict;
  popupState.dictFilter = sources.length < 2 ? 'all' : (last === 'all' || sources.includes(last) ? last : sources[0]);
  popupState.entryIdx = popupState.entries[0] && popupState.entries[0].custom ? 0 : firstVisibleIndex();
  renderPopup();
}

export function hidePopup() {
  cancelHoverTimer();
  popupState.requestId += 1;
  if (popupState.anchor) popupState.anchor.classList.remove('tok-active');
  popupState.anchor = null;
  if (ui.popup) ui.popup.hidden = true;
}

export function isPopupOpen() {
  return ui.popup && !ui.popup.hidden;
}

function tokenQuery(tok) {
  const sentence = tok.dataset.sentence || tok.closest('[data-sentence]')?.dataset.sentence || '';
  const surface = tok.dataset.surface || tok.textContent;
  let offset = Number(tok.dataset.offset);
  if (!Number.isFinite(offset) || sentence.slice(offset, offset + surface.length) !== surface) offset = sentence.indexOf(surface);
  return {
    base: tok.dataset.base || tok.textContent,
    surface,
    reading: tok.dataset.reading || '',
    sentence,
    // Text from this word to the end of the sentence, for longest-match lookups.
    // Phrase tokens are already whole phrases, so they skip it.
    following: tok.classList.contains('tok-phrase') || offset < 0 ? '' : sentence.slice(offset),
    offset,
    phrase: tok.classList.contains('tok-phrase'),
    name: tok.classList.contains('tok-name'),
  };
}

/* ---- Selection lookups: select any text to look it up / save it as a phrase ---- */

const SELECTION_MIN = 2;
const SELECTION_MAX = 40;
let lastPointerType = 'mouse';
let selectionTimer = null;

function containerOf(node) {
  const elNode = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
  if (!elNode) return null;
  for (const c of lookupContainers) if (c.contains(elNode)) return c;
  return null;
}

/** Sentence around the selection (from the nearest annotated element). */
function sentenceForRange(range, text) {
  const pick = (node) => {
    const elNode = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
    return elNode ? (elNode.closest('[data-sentence]')?.dataset.sentence || '') : '';
  };
  const candidates = [pick(range.startContainer), pick(range.endContainer)];
  const ancestor = range.commonAncestorContainer;
  const ancEl = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement;
  if (ancEl) ancEl.querySelectorAll('[data-sentence]').forEach((n) => candidates.push(n.dataset.sentence));
  return candidates.find((c) => c && c.includes(text)) || candidates.find(Boolean) || text;
}

/** The selection's text without furigana (<rt>/<rp> in EPUB ruby). */
function selectedText(range, sel) {
  const frag = range.cloneContents();
  if (!frag.querySelector || !frag.querySelector('rt, rp')) return sel.toString();
  for (const n of frag.querySelectorAll('rt, rp')) n.remove();
  return frag.textContent;
}

function lookupSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  if (!containerOf(range.commonAncestorContainer)) return;
  const text = selectedText(range, sel).replace(/\s+/g, '');
  if (text.length < SELECTION_MIN || text.length > SELECTION_MAX) return;
  if (!/[\u3040-\u30ff\u3400-\u9fff々〆ヵヶ]/.test(text)) return;
  if (isPopupOpen() && popupState.query && popupState.query.selection && popupState.query.base === text) return;
  // Selecting exactly one word (e.g. 悩み抜いて) is the same as clicking it.
  let startNode = range.startContainer.nodeType === Node.ELEMENT_NODE
    ? range.startContainer.childNodes[range.startOffset] || range.startContainer
    : range.startContainer;
  if (startNode.nodeType !== Node.ELEMENT_NODE) startNode = startNode.parentElement;
  const tokEl = startNode ? startNode.closest('.tok') : null;
  if (tokEl && (tokEl.dataset.surface === text || tokEl.dataset.base === text)) {
    if (popupState.anchor === tokEl && isPopupOpen()) return;
    showPopup(tokenQuery(tokEl), tokEl);
    return;
  }
  const rect = range.getBoundingClientRect();
  showPopup({ base: text, surface: text, reading: '', sentence: sentenceForRange(range, text), following: '', selection: true }, null, rect);
}

/**
 * Enable tap/click (and optional Shift+hover) lookups on .tok spans inside a container.
 * @param {Element} container
 */
export function attachLookup(container) {
  container.addEventListener('click', (e) => {
    const tok = e.target.closest('.tok');
    if (!tok || !container.contains(tok)) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 1) return; // user is selecting text
    e.preventDefault();
    if (popupState.anchor === tok && isPopupOpen()) { hidePopup(); return; }
    showPopup(tokenQuery(tok), tok);
  });
  lookupContainers.add(container);
  // Mouse: look up a selection when the drag ends. Touch selections are
  // handled via selectionchange (handles can be dragged after pointerup).
  container.addEventListener('pointerup', (e) => {
    lastPointerType = e.pointerType || 'mouse';
    if (lastPointerType === 'mouse') setTimeout(lookupSelection, 10);
  });
  container.addEventListener('mousemove', (e) => {
    if (!e.shiftKey || !app.settings.shiftHover || !hover.isMouse) return;
    const tok = e.target.closest('.tok');
    if (!tok || tok === popupState.anchor || tok === hover.pendingTok) return;
    // Restart the timer only when the hovered word changes, so steady movement
    // within one word doesn't keep postponing the popup.
    cancelHoverTimer();
    hover.pendingTok = tok;
    hover.timer = setTimeout(() => {
      hover.timer = null;
      hover.pendingTok = null;
      if (tok.isConnected) showPopup(tokenQuery(tok), tok);
    }, HOVER_DELAY_MS);
  });
}

/* ------------------------------------------------------------------------ */
/* Shift lookups                                                             */
/* ------------------------------------------------------------------------ */

const HOVER_DELAY_MS = 40;
const lookupContainers = new Set();
const hover = { x: -1, y: -1, isMouse: true, pendingTok: null, timer: null };

function cancelHoverTimer() {
  clearTimeout(hover.timer);
  hover.timer = null;
  hover.pendingTok = null;
}

function isEditable(node) {
  if (!node || node === document.body) return false;
  return node.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName);
}

/* ---- Keyboard shortcuts for the popup (Settings → Keyboard shortcuts) ---- */

function popupButton(selector) {
  if (!isPopupOpen() || popupState.loading) return null;
  const b = ui.popup.querySelector(selector);
  return b && !b.disabled && !b.hidden && !b.closest('[hidden]') ? b : null;
}

function clickPopup(selector) {
  const b = popupButton(selector);
  if (!b) return false;
  b.click();
  return true;
}

function stepEntry(delta) {
  if (!isPopupOpen()) return false;
  const btns = [...ui.popup.querySelectorAll('.dp-entries .dp-entry-btn')];
  if (btns.length < 2) return false;
  const cur = btns.findIndex((b) => b.getAttribute('aria-pressed') === 'true');
  btns[(cur + delta + btns.length) % btns.length].click();
  return true;
}

function initPopupShortcuts() {
  onShortcut('send', () => clickPopup('.dp-actions > .btn:nth-child(1)'));
  onShortcut('queue', () => clickPopup('.dp-actions > .btn:nth-child(2)'));
  onShortcut('known', () => clickPopup('.dp-mark-known, .dp-mark-unknown'));
  onShortcut('name', () => clickPopup('.dp-is-name, .dp-not-name'));
  onShortcut('edit', () => clickPopup('.dp-edit-btn'));
  onShortcut('allSenses', () => clickPopup('.dp-sense-all input'));
  onShortcut('nextEntry', () => stepEntry(1));
  onShortcut('prevEntry', () => stepEntry(-1));
  onShortcut('close', () => {
    if (!isPopupOpen()) return false;
    hidePopup();
    return true;
  });
}

/** Token under the last known mouse position, if it belongs to a lookup container. */
function tokenUnderPointer() {
  if (hover.x < 0) return null;
  const el = document.elementFromPoint(hover.x, hover.y);
  const tok = el && el.closest('.tok');
  if (!tok) return null;
  for (const c of lookupContainers) if (c.contains(tok)) return tok;
  return null;
}

/** Hover a word, then press Shift: look it up without needing to move the mouse. */
function initShiftLookup() {
  document.addEventListener('pointermove', (e) => {
    hover.isMouse = e.pointerType === 'mouse' || e.pointerType === 'pen' || !e.pointerType;
    hover.x = e.clientX;
    hover.y = e.clientY;
  }, { passive: true });
  document.addEventListener('mousemove', (e) => {
    hover.x = e.clientX;
    hover.y = e.clientY;
  }, { passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Shift' || e.repeat || !app.settings.shiftHover || !hover.isMouse) return;
    if (isEditable(document.activeElement)) return;
    const tok = tokenUnderPointer();
    if (!tok || (tok === popupState.anchor && isPopupOpen())) return;
    cancelHoverTimer();
    showPopup(tokenQuery(tok), tok);
  });
  document.addEventListener('keyup', (e) => { if (e.key === 'Shift') cancelHoverTimer(); });
  document.addEventListener('pointerdown', (e) => { lastPointerType = e.pointerType || 'mouse'; }, { passive: true, capture: true });
  document.addEventListener('selectionchange', () => {
    if (lastPointerType === 'mouse') return;
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(lookupSelection, 600);
  });
  window.addEventListener('blur', cancelHoverTimer);
}

/* ------------------------------------------------------------------------ */
/* Init                                                                      */
/* ------------------------------------------------------------------------ */

export function initDictionary(appCtx) {
  app = appCtx;
  const $ = (id) => document.getElementById(id);
  Object.assign(ui, {
    popup: $('dict-popup'),
    files: $('dict-files'),
    drop: $('dict-drop'),
    dictStatus: $('dict-status'),
    dictProgress: $('dict-progress'),
    dictList: $('dict-list'),
    nameList: $('name-list'),
    nameCount: $('name-count'),
    clear: $('dict-clear'),
    online: $('set-online-fallback'),
    proxy: $('set-cors-proxy'),
  });
  const s = app.settings;
  ui.online.checked = !!s.onlineFallback;
  ui.proxy.value = s.corsProxy || '';

  const importFiles = async (files) => {
    const list = [...files].filter((f) => /\.(zip|json)$/i.test(f.name));
    if (!list.length) { app.toast('Choose .zip or .json dictionary files.', 'error'); return; }
    try {
      await loadDictionaryFiles(list);
    } catch (err) {
      app.toast(`Dictionary import failed: ${err.message}`, 'error');
      await refreshDictStatus();
    }
  };
  ui.files.addEventListener('change', async () => {
    if (!ui.files.files.length) return;
    const files = [...ui.files.files];
    ui.files.value = '';
    await importFiles(files);
  });
  ui.drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    ui.drop.classList.add('dragover');
  });
  ui.drop.addEventListener('dragleave', () => ui.drop.classList.remove('dragover'));
  ui.drop.addEventListener('drop', (e) => {
    e.preventDefault();
    ui.drop.classList.remove('dragover');
    if (e.dataTransfer && e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
  });
  ui.clear.addEventListener('click', async () => {
    if (!confirm('Delete the local dictionary from this browser?')) return;
    await clearDictionary();
    app.toast('Local dictionary cleared.');
  });
  ui.online.addEventListener('change', () => {
    s.onlineFallback = ui.online.checked;
    app.saveSettings();
    lookupCache.clear();
    refreshDictStatus();
  });
  ui.proxy.addEventListener('change', () => {
    s.corsProxy = ui.proxy.value.trim();
    app.saveSettings();
    lookupCache.clear();
  });

  initShiftLookup();

  // Close on Escape / outside tap.
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isPopupOpen()) hidePopup(); });
  document.addEventListener('pointerdown', (e) => {
    if (!isPopupOpen()) return;
    if (ui.popup.contains(e.target) || e.target.closest('.tok')) return;
    hidePopup();
  }, true);
  window.addEventListener('resize', positionPopup);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', positionPopup);
    window.visualViewport.addEventListener('scroll', positionPopup);
  }
  window.addEventListener('scroll', positionPopup, { passive: true, capture: true });
  app.on('cap-changed', () => { if (isPopupOpen() && !popupState.loading) renderPopup(); });

  initPopupShortcuts();
  window.addEventListener('storage', (e) => {
    if (e.key === NAMES_KEY || e.key === NOT_NAMES_KEY) {
      applyNameOverrides();
      app.emit('known-changed');
    }
  });
  applyNameOverrides();
  migrateNames().finally(() => {
    refreshDictStatus();
    refreshPhrases();
  });
}
