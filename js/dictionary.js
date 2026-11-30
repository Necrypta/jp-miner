// js/dictionary.js
// Hybrid dictionary: offline IndexedDB (Yomitan term banks / JMdict JSON) with an
// online Jisho fallback, plus the floating lookup popup with mining actions.

import { katakanaToHiragana, hiraganaToKatakana } from './tokenizer.js';
import { addMinedNote, queueCsv, capReached } from './anki.js';
import { listZipEntries, readZipEntryText } from './zip.js';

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
  sense: 0,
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
}

/* ------------------------------------------------------------------------ */
/* Parsing                                                                   */
/* ------------------------------------------------------------------------ */

const SKIP_SC_CONTENT = new Set([
  'example-sentence', 'example-sentence-a', 'example-sentence-b', 'attribution', 'backlink', 'forms',
  'xref', 'xref-content', 'xref-glossary', 'antonym', 'antonym-content', 'references', 'extra-info',
  'misc-info', 'field-info', 'dialect-info', 'sense-note', 'lang-source', 'lang-source-wasei',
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
  if (dc === 'part-of-speech-info') {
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
    if (dc === 'part-of-speech-info') {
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
    const [term, reading, defTags, rules, score, glossary] = e;
    const senses = glossaryToSenses(glossary);
    if (!senses.length) continue;
    const entryPos = [...new Set([...splitTags(defTags), ...splitTags(rules)])];
    for (const sense of senses) if (!sense.pos.length) sense.pos = entryPos;
    out.push({ term, reading: reading || term, senses, score: Number(score) || 0, source });
  }
  return out;
}

function parseJmdictSimplified(words, tagMap, source) {
  const out = [];
  const tagLabel = (t) => (tagMap && tagMap[t]) ? t : t;
  for (const w of words) {
    const kanji = (w.kanji || []).map((k) => ({ text: k.text, common: !!k.common }));
    const kana = (w.kana || []).map((k) => ({ text: k.text, common: !!k.common, applies: k.appliesToKanji || ['*'] }));
    const senses = (w.sense || []).map((s) => ({
      pos: (s.partOfSpeech || []).map(tagLabel),
      glosses: (s.gloss || []).filter((g) => !g.lang || g.lang === 'eng').map((g) => g.text).filter(Boolean),
      appliesToKanji: s.appliesToKanji || ['*'],
      appliesToKana: s.appliesToKana || ['*'],
    })).filter((s) => s.glosses.length);
    if (!senses.length) continue;
    const common = kanji.some((k) => k.common) || kana.some((k) => k.common);
    const strip = (s) => ({ pos: s.pos, glosses: s.glosses });
    if (kanji.length) {
      for (const k of kanji) {
        const r = kana.find((x) => x.applies.includes('*') || x.applies.includes(k.text)) || kana[0];
        const reading = r ? r.text : k.text;
        const sense = senses.filter((s) => (s.appliesToKanji.includes('*') || s.appliesToKanji.includes(k.text))).map(strip);
        if (sense.length) out.push({ term: k.text, reading, senses: sense, score: common ? 100 : 0, source });
      }
      // Kana spellings that apply to no kanji (e.g. search-only forms) get their own record.
      for (const r of kana.filter((x) => Array.isArray(x.applies) && x.applies.length === 0)) {
        const sense = senses.filter((s) => s.appliesToKana.includes('*') || s.appliesToKana.includes(r.text)).map(strip);
        if (sense.length) out.push({ term: r.text, reading: r.text, senses: sense, score: r.common ? 100 : 0, source });
      }
    } else {
      for (const r of kana) {
        const sense = senses.filter((s) => s.appliesToKana.includes('*') || s.appliesToKana.includes(r.text)).map(strip);
        if (sense.length) out.push({ term: r.text, reading: r.text, senses: sense, score: r.common ? 100 : 0, source });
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

async function storeRecords(records, label, done, total) {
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
  for (let i = 0; i < jsonFiles.length; i++) {
    const entry = jsonFiles[i];
    setDictStatus(`Unzipping ${base(entry.name)} (${i + 1}/${jsonFiles.length})…`);
    const parsed = parseJsonText(await readZipEntryText(file, entry), entry.name, title);
    await storeRecords(parsed.records, `${title} ${i + 1}/${jsonFiles.length}`, i + 1, jsonFiles.length);
    count += parsed.records.length;
    await new Promise((r) => setTimeout(r, 0)); // let the page breathe between banks
  }
  loaded.push({ name: label, kind: 'yomitan-zip', count });
  return count;
}

/** Load dictionary files (.zip or .json) into IndexedDB. */
export async function loadDictionaryFiles(files) {
  const list = [...files].sort((x, y) => naturalCompare(x.name, y.name));
  let added = 0;
  const skipped = [];
  const loaded = (await getMeta('files')) || [];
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
          const parsed = parseJsonText(await file.text(), file.name, file.name.replace(/\.json$/i, ''));
          if (!parsed.records.length) {
            if (!['yomitan-index', 'yomitan-meta', 'yomitan-tags'].includes(parsed.kind)) skipped.push(`${file.name} (${parsed.kind})`);
            continue;
          }
          await storeRecords(parsed.records, file.name, fi + 1, list.length);
          added += parsed.records.length;
          loaded.push({ name: parsed.title || file.name, kind: parsed.kind, count: parsed.records.length });
        }
      } catch (err) {
        skipped.push(err.message);
      }
      await setMeta('files', loaded);
    }
  } finally {
    setDictBusy(false);
    lookupCache.clear();
    await refreshDictStatus();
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

function renderDictList(files) {
  if (!ui.dictList) return;
  ui.dictList.textContent = '';
  for (const f of files) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'dict-name';
    name.textContent = f.name;
    const count = document.createElement('span');
    count.className = 'dict-count';
    count.textContent = `${Number(f.count || 0).toLocaleString()} entries`;
    li.append(name, count);
    ui.dictList.appendChild(li);
  }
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

function mergeEntries(records, source) {
  const map = new Map();
  for (const r of records) {
    const key = `${r.term}|${r.reading}`;
    let e = map.get(key);
    if (!e) {
      e = { term: r.term, reading: r.reading, senses: [], score: r.score || 0, source: r.source ? `${source}: ${r.source}` : source };
      map.set(key, e);
    }
    e.score = Math.max(e.score, r.score || 0);
    for (const s of r.senses) {
      const sig = s.glosses.join('|');
      if (!e.senses.some((x) => x.glosses.join('|') === sig)) e.senses.push({ pos: s.pos || [], glosses: s.glosses });
    }
  }
  return [...map.values()];
}

async function localLookup(candidates) {
  if (!localCount) return [];
  const seen = new Set();
  const groups = [];
  for (const c of candidates) {
    let recs = await getByIndex('term', c);
    if (!recs.length) recs = await getByIndex('reading', c);
    const fresh = recs.filter((r) => !seen.has(r.id));
    fresh.forEach((r) => seen.add(r.id));
    if (fresh.length) {
      const merged = mergeEntries(fresh, 'local').sort((a, b) => b.score - a.score);
      groups.push(...merged);
    }
    if (groups.length >= MAX_ENTRIES) break;
  }
  return mergeEntries(groups.flatMap((g) => g.senses.map((s) => ({ term: g.term, reading: g.reading, senses: [s], score: g.score, source: '' }))), 'local')
    .slice(0, MAX_ENTRIES);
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
export async function lookup({ base, surface, reading }) {
  const candidates = [...new Set([base, surface, reading, reading && hiraganaToKatakana(reading), base && katakanaToHiragana(base)].filter(Boolean))];
  const key = candidates.join('|');
  if (lookupCache.has(key)) return lookupCache.get(key);
  let result = { entries: [], source: '' };
  try {
    const local = await localLookup(candidates);
    if (local.length) result = { entries: local, source: 'Local dictionary' };
  } catch (err) {
    console.warn('Local lookup failed', err);
  }
  if (!result.entries.length && app.settings.onlineFallback) {
    try {
      let online = await jishoLookup(base || surface);
      if (!online.length && surface && surface !== base) online = await jishoLookup(surface);
      result = { entries: online, source: 'jisho.org' };
    } catch (err) {
      result = { entries: [], source: 'jisho.org', error: `Online lookup failed: ${err.message}` };
      return result; // don't cache failures
    }
  }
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

/** HTML for the definition field (reading + selected sense(s)). */
export function buildDefinitionHtml(entry, senseSel) {
  if (!entry) return '';
  const senses = senseSel === 'all' ? entry.senses : [entry.senses[senseSel] || entry.senses[0]].filter(Boolean);
  const body = senses.map((s, i) => {
    const num = senses.length > 1 ? `${i + 1}. ` : '';
    const pos = s.pos && s.pos.length ? `<i>(${escapeHtml(s.pos.join(', '))})</i> ` : '';
    return `${num}${pos}${escapeHtml(s.glosses.join('; '))}`;
  }).join('<br>');
  const reading = entry.reading && entry.reading !== entry.term ? `${escapeHtml(entry.reading)}<br>` : '';
  return reading + body;
}

/** HTML for the sentence field with the target surface bolded. */
export function buildSentenceHtml(sentence, surface) {
  const esc = escapeHtml(sentence || '');
  const target = escapeHtml(surface || '');
  if (!target) return esc;
  const idx = esc.indexOf(target);
  if (idx < 0) return esc;
  return `${esc.slice(0, idx)}<b>${target}</b>${esc.slice(idx + target.length)}`;
}

function currentPayload() {
  const q = popupState.query;
  const entry = popupState.entries[popupState.entryIdx];
  const word = entry ? entry.term : (q.base || q.surface);
  return {
    word,
    base: q.base,
    reading: entry ? entry.reading : (q.reading || ''),
    definition: buildDefinitionHtml(entry, popupState.sense),
    sentence: buildSentenceHtml(q.sentence, q.surface),
  };
}

function renderSentence(sentence, surface) {
  const box = el('div', { class: 'dp-sentence', lang: 'ja' });
  const idx = surface ? sentence.indexOf(surface) : -1;
  if (idx < 0) { box.textContent = sentence; return box; }
  box.append(sentence.slice(0, idx), el('b', { text: surface }), sentence.slice(idx + surface.length));
  return box;
}

function renderPopup() {
  const p = ui.popup;
  const q = popupState.query;
  p.textContent = '';
  const entry = popupState.entries[popupState.entryIdx];
  const known = app.knownWords.has(q.base) || (entry && app.knownWords.has(entry.term));

  const title = el('div', {}, [
    el('div', { class: 'dp-word', lang: 'ja', text: entry ? entry.term : (q.base || q.surface) }),
    (entry && entry.reading && entry.reading !== entry.term) || (!entry && q.reading && q.reading !== q.base)
      ? el('div', { class: 'dp-reading', lang: 'ja', text: entry ? entry.reading : q.reading }) : null,
    el('div', { class: 'dp-source' }, [
      popupState.source || '',
      known ? el('span', { class: 'tag good dp-known', text: 'known' }) : null,
    ]),
  ]);
  p.appendChild(el('div', { class: 'dp-head' }, [
    title,
    el('button', { type: 'button', class: 'icon-btn dp-close', title: 'Close', 'aria-label': 'Close', text: '✕', onclick: hidePopup }),
  ]));

  if (popupState.loading) {
    p.appendChild(el('div', { class: 'dp-msg', text: 'Looking up…' }));
  } else if (!entry) {
    p.appendChild(el('div', { class: 'dp-msg', text: popupState.error || `No dictionary entry found for 「${q.base || q.surface}」.` }));
  } else {
    if (popupState.entries.length > 1) {
      p.appendChild(el('div', { class: 'dp-entries' }, popupState.entries.map((e, i) => el('button', {
        type: 'button',
        class: 'btn dp-entry-btn',
        'aria-pressed': String(i === popupState.entryIdx),
        text: e.reading && e.reading !== e.term ? `${e.term}【${e.reading}】` : e.term,
        onclick: () => { popupState.entryIdx = i; popupState.sense = 0; renderPopup(); },
      }))));
    }
    const list = el('ul', { class: 'dp-senses' });
    const name = `dp-sense-${popupState.requestId}`;
    if (entry.senses.length > 1) {
      list.appendChild(el('li', {}, el('label', { class: 'dp-sense' }, [
        el('input', { type: 'radio', name, value: 'all', checked: popupState.sense === 'all', onchange: () => { popupState.sense = 'all'; } }),
        el('span', { text: 'All senses' }),
      ])));
    }
    entry.senses.forEach((s, i) => {
      list.appendChild(el('li', {}, el('label', { class: 'dp-sense' }, [
        el('input', { type: 'radio', name, value: String(i), checked: popupState.sense === i, onchange: () => { popupState.sense = i; } }),
        el('span', {}, [
          entry.senses.length > 1 ? `${i + 1}. ` : '',
          s.pos && s.pos.length ? el('span', { class: 'dp-pos' }, s.pos.slice(0, 4).map((t) => el('span', { class: 'tag', text: t }))) : null,
          s.glosses.join('; '),
        ]),
      ])));
    });
    p.appendChild(list);
  }

  if (q.sentence) p.appendChild(renderSentence(q.sentence, q.surface));

  const reached = capReached();
  const sendBtn = el('button', {
    type: 'button',
    class: reached ? 'btn muted-cap' : 'btn btn-primary',
    text: reached ? 'Cap reached · Send anyway' : 'Send to Anki',
    title: reached ? 'Daily mining cap reached' : 'Add a note via AnkiConnect',
    disabled: popupState.loading,
    onclick: async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      const payload = currentPayload();
      try {
        await addMinedNote(payload);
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
    title: 'Add to the offline CSV queue (Triage view → Download)',
    disabled: popupState.loading,
    onclick: () => {
      const payload = currentPayload();
      try {
        const n = queueCsv(payload);
        app.toast(`Queued 「${payload.word}」 for CSV (${n} in queue).`, 'success');
        hidePopup();
      } catch (err) {
        app.toast(err.message, 'error');
      }
    },
  });
  p.appendChild(el('div', { class: 'dp-actions' }, [sendBtn, csvBtn]));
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
export async function showPopup(query, anchor) {
  const reqId = ++popupState.requestId;
  if (popupState.anchor && popupState.anchor !== anchor) popupState.anchor.classList.remove('tok-active');
  Object.assign(popupState, { query, anchor: anchor || null, rect: anchor ? anchor.getBoundingClientRect() : null, entries: [], entryIdx: 0, sense: 0, loading: true, error: '', source: '' });
  if (anchor) anchor.classList.add('tok-active');
  ui.popup.hidden = false;
  renderPopup();
  const res = await lookup(query);
  if (reqId !== popupState.requestId) return;
  Object.assign(popupState, { entries: res.entries, source: res.source, error: res.error || '', loading: false });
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
  return {
    base: tok.dataset.base || tok.textContent,
    surface: tok.dataset.surface || tok.textContent,
    reading: tok.dataset.reading || '',
    sentence: tok.dataset.sentence || tok.closest('[data-sentence]')?.dataset.sentence || '',
  };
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

  refreshDictStatus();
}
