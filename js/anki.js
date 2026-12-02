// js/anki.js
// AnkiConnect client (deck/model/field discovery, known-word sync, daily cap,
// note export, triage helpers) and the offline CSV queue.

import { normalizeHeadwords, stripHtml, setForcedUnknown, clauseSpans } from './tokenizer.js';

const KNOWN_CACHE_KEY = 'jpminer.knownWords';
const LOCAL_KNOWN_KEY = 'jpminer.localKnown';
const LOCAL_UNKNOWN_KEY = 'jpminer.localUnknown';
const QUEUE_KEY = 'jpminer.csvQueue';

const WORD_FIELD_PRIORITY = ['front', 'expression', 'word', 'vocab', 'vocabkanji', 'vocabulary', 'term', 'japanese', 'kanji', 'target'];
const DEF_FIELD_PRIORITY = ['back', 'meaning', 'glossary', 'definition', 'meanings', 'english', 'gloss', 'vocabdef'];
const SENT_FIELD_PRIORITY = ['sentence', 'context', 'example', 'sentencejp', 'sentencekanji', 'expressionsentence', 'contextsentence'];

let app = null;
let connected = false;
let todayCount = 0;
// Context sentences of today's notes (normalized) → number of notes. Two or
// more cards from one clause of a sentence are a 2T pair; a lone card counts as 1T.
let todaySentences = new Map();
let ankiWords = new Set();
let localKnown = new Set();
let localUnknown = new Set(); // "Make unknown": overrides Anki and local known marks
let currentFields = [];
let countTimer = null;
let syncing = false;

const ui = {};

/* ------------------------------------------------------------------------ */
/* Low level                                                                 */
/* ------------------------------------------------------------------------ */

function ankiUrl() {
  return (app?.settings.ankiUrl || 'http://127.0.0.1:8765').trim().replace(/\/+$/, '');
}

function siteOrigin() {
  return window.location.origin;
}

/**
 * After a request fails at the network level, tell "Anki is running but refuses
 * this site" (CORS) apart from "nothing reachable / blocked by the browser".
 * A no-cors request succeeds whenever the server answers at all.
 */
async function diagnoseFailure(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    await fetch(url, { mode: 'no-cors', signal: ctrl.signal, cache: 'no-store' });
    return 'refused';
  } catch {
    return 'unreachable';
  } finally {
    clearTimeout(timer);
  }
}

function ankiError(message, kind) {
  return Object.assign(new Error(message), { kind });
}

/**
 * Call an AnkiConnect action. The body is sent as text/plain so the request
 * is a CORS "simple request" (AnkiConnect parses the raw body as JSON).
 */
export async function invoke(action, params = {}, timeoutMs = 8000) {
  const url = ankiUrl();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const body = { action, version: 6, params };
  if (app?.settings.ankiKey) body.key = app.settings.ankiKey;
  let res;
  try {
    res = await fetch(url, { method: 'POST', body: JSON.stringify(body), signal: ctrl.signal });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw ankiError(`AnkiConnect at ${url} did not answer in time.`, 'timeout');
    if ((await diagnoseFailure(url)) === 'refused') {
      throw ankiError(`Anki is running, but AnkiConnect is refusing this site (${siteOrigin()}). `
        + 'Click "Connect / Refresh" and answer the permission dialog in Anki, '
        + `or add "${siteOrigin()}" to webCorsOriginList in AnkiConnect's config.`, 'refused');
    }
    throw ankiError(`Can't reach AnkiConnect at ${url}. Make sure Anki is open. If it is, the browser or an extension `
      + 'is blocking this site from reaching your computer: check for a permission prompt in the address bar, '
      + 'uBlock Origin\'s "Block Outsider Intrusion into LAN" filter list, or Brave Shields.', 'unreachable');
  }
  clearTimeout(timer);
  if (res.status === 403) throw ankiError(`AnkiConnect refused this site (${siteOrigin()}). Click "Connect / Refresh" to request access.`, 'refused');
  if (!res.ok) throw ankiError(`AnkiConnect HTTP ${res.status}`, 'http');
  const json = await res.json();
  if (json && typeof json === 'object' && 'error' in json) {
    if (json.error) {
      if (/api ?key/i.test(json.error)) {
        throw ankiError('AnkiConnect requires an API key. Enter it under Settings → AnkiConnect → API key.', 'apikey');
      }
      throw ankiError(`AnkiConnect: ${json.error}`, 'api');
    }
    return json.result;
  }
  return json;
}

/**
 * Ask Anki to trust this site. Anki shows a "A website wants to access Anki"
 * dialog (only for untrusted origins) and adds the site to webCorsOriginList
 * when the user clicks Yes. This is the one action AnkiConnect answers for any origin.
 */
async function requestPermission() {
  setStatus('Anki is asking whether to allow this site — answer the dialog in the Anki window.');
  let result;
  try {
    result = await invoke('requestPermission', {}, 120000);
  } catch (err) {
    // Older AnkiConnect versions don't have requestPermission (and answer it
    // without CORS headers for untrusted sites, which looks like a refusal).
    if (err.kind === 'api' || err.kind === 'refused') {
      throw ankiError(`Your AnkiConnect version can't ask for permission. Add "${siteOrigin()}" to webCorsOriginList `
        + "in AnkiConnect's config (Tools → Add-ons → AnkiConnect → Config) and restart Anki, or update AnkiConnect.", 'refused');
    }
    throw err;
  }
  if (!result || result.permission !== 'granted') {
    throw ankiError(`Anki denied access for ${siteOrigin()}. If you ticked "Ignore further requests", remove the site from `
      + "ignoreOriginList in AnkiConnect's config (Tools → Add-ons → AnkiConnect → Config), then click Connect / Refresh again.", 'denied');
  }
  if (result.requireApikey && !app.settings.ankiKey) {
    throw ankiError('Access granted, but AnkiConnect requires an API key. Enter it under Settings → AnkiConnect → API key.', 'apikey');
  }
  return result;
}

function quote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function deckQuery(deckName) {
  return deckName ? `deck:${quote(deckName)}` : '';
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (err) { console.warn('localStorage write failed', key, err); }
}

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/** Pick a field from a list by priority (exact, then substring match). */
export function autoMatchField(fields, priority, avoid = []) {
  const candidates = fields.filter((f) => !avoid.includes(f));
  const lower = candidates.map((f) => f.toLowerCase().replace(/[\s_-]/g, ''));
  for (const p of priority) {
    const i = lower.indexOf(p);
    if (i >= 0) return candidates[i];
  }
  for (const p of priority) {
    const i = lower.findIndex((f) => f.includes(p));
    if (i >= 0) return candidates[i];
  }
  return '';
}

/**
 * Read a field from an AnkiConnect `fields` object ({name:{value,order}}),
 * using the preferred name, then a priority list, then the field at `fallbackOrder`.
 */
export function getFieldValue(fields, preferred, priority = [], fallbackOrder = -1) {
  if (!fields) return '';
  if (preferred && fields[preferred]) return fields[preferred].value;
  const names = Object.keys(fields);
  const match = autoMatchField(names, priority);
  if (match) return fields[match].value;
  if (fallbackOrder >= 0) {
    const byOrder = names.find((n) => fields[n].order === fallbackOrder);
    if (byOrder) return fields[byOrder].value;
  }
  return '';
}

/* ------------------------------------------------------------------------ */
/* State getters                                                             */
/* ------------------------------------------------------------------------ */

export function isConnected() { return connected; }
export function getTodayCount() { return todayCount; }
export function capReached() { return todayCount >= (Number(app?.settings.dailyCap) || 20); }

/** Normalize a sentence (plain text or field HTML) for comparing today's notes. */
export function sentenceKey(sentence) {
  return stripHtml(String(sentence || '')).replace(/[\s\u3000]+/g, '');
}

/**
 * Key for counting today's cards: the sentence plus the clause the mined word
 * is in, found from the bolded word in the sentence (or the word itself).
 * Cards sharing a key are a 2T pair; cards from different clauses of one
 * sentence each count as 1T.
 * @param {string} sentence sentence field (HTML with <b>word</b>) or plain text
 * @param {string} [word]
 */
export function cardKey(sentence, word = '') {
  const html = String(sentence || '');
  const key = sentenceKey(html);
  if (!key) return '';
  let offset = -1;
  const b = html.search(/<b[\s>]/i);
  if (b >= 0) offset = sentenceKey(html.slice(0, b)).length;
  if (offset < 0 && word) offset = key.indexOf(sentenceKey(word));
  if (offset < 0) return key;
  const clauses = clauseSpans(key);
  if (clauses.length < 2) return key;
  let idx = 0;
  while (idx + 1 < clauses.length && offset >= clauses[idx + 1].start) idx++;
  return `${key}#${idx}`;
}

/** Daily limits: the 2T limit (even, ≤ cap) and the 1T limit (cap − 2T). */
export function capLimits() {
  const cap = Number(app?.settings.dailyCap) || 20;
  const raw = Number(app?.settings.twoTCap);
  const want = Number.isFinite(raw) ? raw : 6;
  const twoT = Math.max(0, Math.min(cap - (cap % 2), want - (want % 2)));
  return { cap, oneT: cap - twoT, twoT };
}

/** Cards mined today as 1T and as 2T (cards whose sentence clause has another card today). */
export function tierCounts() {
  let twoT = 0;
  for (const n of todaySentences.values()) if (n >= 2) twoT += n;
  return { oneT: Math.max(0, todayCount - twoT), twoT, total: todayCount };
}

/**
 * How mining one more card from this sentence clause counts.
 * A second card from a clause that already has one today makes a 2T pair
 * (the first card moves from 1T to 2T). The first card from a 2T sentence
 * counts as 1T until its pair is mined, so mining just one word of a 2T
 * sentence never uses up the 2T limit; if the 1T limit is full it may still
 * start a pair while the 2T limit has room for one.
 * @param {string} sentence the sentence as it will be sent (with the word in <b>)
 * @param {boolean} is2T the word's clause is highlighted as 2T
 * @param {string} [word]
 * @returns {{tier:'1T'|'2T', reached:boolean, pairStart:boolean}}
 */
export function capStatus(sentence, is2T = false, word = '') {
  const lim = capLimits();
  const c = tierCounts();
  const prior = todaySentences.get(cardKey(sentence, word)) || 0;
  if (prior >= 1 && lim.twoT > 0) {
    return { tier: '2T', reached: c.twoT + (prior === 1 ? 2 : 1) > lim.twoT, pairStart: false };
  }
  const oneFull = c.oneT >= lim.oneT;
  if (is2T && oneFull && c.twoT + 2 <= lim.twoT) return { tier: '2T', reached: false, pairStart: true };
  return { tier: '1T', reached: oneFull, pairStart: false };
}
export function getMapping() {
  const s = app.settings;
  return { deck: s.deck, model: s.model, word: s.fieldWord, def: s.fieldDef, sent: s.fieldSent };
}

/* ------------------------------------------------------------------------ */
/* Known words                                                               */
/* ------------------------------------------------------------------------ */

function rebuildKnown() {
  app.knownWords.clear();
  for (const w of ankiWords) app.knownWords.add(w);
  for (const w of localKnown) app.knownWords.add(w);
  for (const w of localUnknown) app.knownWords.delete(w);
  setForcedUnknown(localUnknown);
  if (ui.knownCount) ui.knownCount.textContent = String(app.knownWords.size);
  app.emit('known-changed');
}

/** Mark a word as known locally (persisted, survives Anki re-syncs). */
export function addLocalKnown(...words) {
  let changed = false;
  for (const w of words) {
    if (!w) continue;
    if (localUnknown.delete(w)) changed = true;
    // Words already known from Anki only needed the unknown mark removed.
    if (!localKnown.has(w) && !ankiWords.has(w)) { localKnown.add(w); changed = true; }
  }
  if (!changed) return;
  saveLocalMarks();
  rebuildKnown();
}

/** Mark words as unknown (persisted; overrides Anki decks and "known" marks). */
export function markUnknown(...words) {
  let changed = false;
  for (const w of words) {
    if (!w) continue;
    if (localKnown.delete(w)) changed = true;
    if (!localUnknown.has(w)) { localUnknown.add(w); changed = true; }
  }
  if (!changed) return;
  saveLocalMarks();
  rebuildKnown();
}

/** Remove any mark (known or unknown) the user put on these words. */
export function clearMarks(...words) {
  let changed = false;
  for (const w of words) if (localKnown.delete(w) | localUnknown.delete(w)) changed = true;
  if (!changed) return;
  saveLocalMarks();
  rebuildKnown();
}

function saveLocalMarks() {
  saveJSON(LOCAL_KNOWN_KEY, [...localKnown]);
  saveJSON(LOCAL_UNKNOWN_KEY, [...localUnknown]);
}

/** Remove words from the local "marked known" list only (Anki-derived words stay known). */
export function unmarkKnown(...words) {
  let changed = false;
  for (const w of words) if (localKnown.delete(w)) changed = true;
  if (!changed) return;
  saveJSON(LOCAL_KNOWN_KEY, [...localKnown]);
  rebuildKnown();
}

export function isLocallyKnown(word) {
  return localKnown.has(word);
}

export function isKnownFromAnki(word) {
  return ankiWords.has(word);
}

/** Locally marked words, newest first. */
export function getLocalKnown() {
  return [...localKnown].reverse();
}

export function clearLocalKnown() {
  localKnown = new Set();
  localUnknown = new Set();
  saveLocalMarks();
  rebuildKnown();
}

/** Settings list of words marked known or unknown by hand, newest first. */
function renderMarkedList() {
  if (!ui.markedList) return;
  const marks = [
    ...[...localUnknown].reverse().map((w) => ({ w, kind: 'unknown' })),
    ...getLocalKnown().map((w) => ({ w, kind: 'known' })),
  ];
  ui.markedCount.textContent = String(marks.length);
  ui.markedList.textContent = '';
  ui.markedClear.disabled = !marks.length;
  if (!marks.length) {
    ui.markedList.appendChild(Object.assign(document.createElement('li'), { className: 'muted small', textContent: 'Nothing marked yet. Use "Mark known" or "Make unknown" in the dictionary popup.' }));
    return;
  }
  for (const { w, kind } of marks) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.lang = 'ja';
    span.textContent = w;
    const tag = document.createElement('span');
    tag.className = `mark-tag mark-${kind}`;
    tag.textContent = kind;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn marked-remove';
    btn.title = `Remove the "${kind}" mark from 「${w}」`;
    btn.setAttribute('aria-label', `Remove mark from ${w}`);
    btn.textContent = '✕';
    btn.addEventListener('click', () => clearMarks(w));
    li.append(span, tag, btn);
    ui.markedList.appendChild(li);
  }
}

/** Remove a word from both the Anki-derived and local known sets. */
export function forgetKnown(...words) {
  for (const w of words) { ankiWords.delete(w); localKnown.delete(w); }
  saveLocalMarks();
  saveJSON(KNOWN_CACHE_KEY, [...ankiWords]);
  rebuildKnown();
}

/** Ticked Known Words Source entries: '__target__', '__all__' or deck names. */
function getKnownSources() {
  const list = app.settings.knownSources;
  return Array.isArray(list) ? list : ['__target__'];
}

/** Whether the ticked sources can be synced right now. */
function canSyncKnown() {
  const sources = getKnownSources();
  return sources.some((src) => src !== '__target__') || (sources.includes('__target__') && !!app.settings.deck);
}

/** Resolve ticked sources into labelled Anki searches. */
function knownQueries() {
  const s = app.settings;
  const sources = getKnownSources();
  if (!sources.length) throw new Error('Tick at least one deck under Known Words Source.');
  if (sources.includes('__all__')) return [{ label: 'All decks', query: 'deck:*' }];
  const out = [];
  for (const src of sources) {
    const deck = src === '__target__' ? s.deck : src;
    if (!deck) {
      if (sources.length === 1) throw new Error('Select a Target Export Deck first, or tick other decks under Known Words Source.');
      continue;
    }
    if (!out.some((q) => q.label === deck)) out.push({ label: deck, query: deckQuery(deck) });
  }
  return out;
}

/**
 * Pull every headword from the ticked Known Words Source decks into the known
 * set. Decks may use different note types; the word field is chosen per note.
 */
export async function syncKnownWords() {
  if (syncing) return;
  syncing = true;
  const s = app.settings;
  try {
    const queries = knownQueries();
    const suffix = s.knownExcludeSuspended ? ' -is:suspended' : '';
    setStatus('Syncing known words…');
    const perSource = [];
    const allIds = new Set();
    for (const q of queries) {
      const ids = await invoke('findNotes', { query: `${q.query}${suffix}` }, 30000);
      perSource.push({ label: q.label, ids });
      for (const id of ids) allIds.add(id);
    }
    const noteWords = new Map();
    const ids = [...allIds];
    let done = 0;
    for (const batch of chunk(ids, 500)) {
      const infos = await invoke('notesInfo', { notes: batch }, 60000);
      for (const note of infos) {
        if (!note || !note.fields) continue;
        const value = getFieldValue(note.fields, s.fieldWord, WORD_FIELD_PRIORITY, 0);
        noteWords.set(note.noteId, normalizeHeadwords(value));
      }
      done += batch.length;
      setStatus(`Syncing known words… ${done} / ${ids.length} notes`);
    }
    const words = new Set();
    for (const list of noteWords.values()) for (const w of list) words.add(w);
    const breakdown = perSource.map(({ label, ids: deckIds }) => {
      const deckWords = new Set();
      for (const id of deckIds) for (const w of noteWords.get(id) || []) deckWords.add(w);
      return `${label}: ${deckWords.size.toLocaleString()}`;
    });
    ankiWords = words;
    saveJSON(KNOWN_CACHE_KEY, [...ankiWords]);
    rebuildKnown();
    setStatus(`Connected · ${ankiWords.size.toLocaleString()} known words (${breakdown.join(' · ')}).`);
  } catch (err) {
    setStatus(err.message, true);
    app.toast(err.message, 'error');
  } finally {
    syncing = false;
  }
}

/* ------------------------------------------------------------------------ */
/* Daily cap badge                                                           */
/* ------------------------------------------------------------------------ */

export function updateBadge() {
  const lim = capLimits();
  const c = tierCounts();
  const cap = lim.cap;
  if (ui.oneTInfo) ui.oneTInfo.textContent = String(lim.oneT);
  if (!ui.badge) return;
  ui.badge.textContent = lim.twoT
    ? `1T ${c.oneT}/${lim.oneT} · 2T ${c.twoT}/${lim.twoT}`
    : `${todayCount} / ${cap} mined today`;
  ui.badge.classList.toggle('cap-reached', todayCount >= cap);
  ui.badge.classList.toggle('offline', !connected);
  const total = `${todayCount} / ${cap} cards today`;
  ui.badge.title = connected
    ? (todayCount >= cap ? `${total} — daily cap reached, consider stopping for today.` : `${total} (added:1 in the target deck). 2T = two cards from one clause of a sentence.`)
    : `${total} — AnkiConnect not connected, count reflects this session only`;
  app.emit('cap-changed', { count: todayCount, cap, reached: todayCount >= cap });
}

export async function refreshDailyCount() {
  if (!connected) { updateBadge(); return todayCount; }
  try {
    const q = `added:1 ${deckQuery(app.settings.deck)}`.trim();
    const ids = await invoke('findNotes', { query: q });
    todayCount = ids.length;
    const sentences = new Map();
    const field = app.settings.fieldSent;
    if (field && ids.length) {
      const infos = [];
      for (const batch of chunk(ids, 200)) infos.push(...await invoke('notesInfo', { notes: batch }, 30000));
      const wordField = app.settings.fieldWord;
      for (const info of infos) {
        const key = cardKey(info?.fields?.[field]?.value, stripHtml(info?.fields?.[wordField]?.value || ''));
        if (key) sentences.set(key, (sentences.get(key) || 0) + 1);
      }
    }
    todaySentences = sentences;
  } catch (err) {
    console.warn(err);
  }
  updateBadge();
  return todayCount;
}

/* ------------------------------------------------------------------------ */
/* Selectors                                                                 */
/* ------------------------------------------------------------------------ */

function fillSelect(select, options, selected, placeholder) {
  select.textContent = '';
  if (placeholder !== undefined) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = placeholder;
    select.appendChild(o);
  }
  for (const opt of options) {
    const o = document.createElement('option');
    if (typeof opt === 'string') { o.value = opt; o.textContent = opt; } else { o.value = opt.value; o.textContent = opt.label; }
    select.appendChild(o);
  }
  const values = [...select.options].map((o) => o.value);
  select.value = values.includes(selected) ? selected : (values[0] ?? '');
}

let knownDecks = [];
let knownSyncTimer = null;

/** Checklist of decks for Known Words Source (any combination, across deck groups). */
function renderKnownSources(decks) {
  const s = app.settings;
  const sources = getKnownSources();
  knownDecks = [...new Set([...decks, ...sources.filter((src) => !src.startsWith('__'))])].sort((a, b) => a.localeCompare(b));
  const box = ui.knownSources;
  box.textContent = '';
  const row = (value, label, extraClass = '') => {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = value;
    input.checked = sources.includes(value);
    const span = document.createElement('span');
    span.textContent = label;
    const lab = document.createElement('label');
    lab.className = `check-row ${extraClass}`.trim();
    lab.dataset.deck = value;
    lab.append(input, span);
    box.appendChild(lab);
  };
  row('__target__', s.deck ? `Target deck (${s.deck})` : 'Target deck', 'special');
  row('__all__', 'All decks', 'special');
  for (const d of knownDecks) row(d, d);
  ui.knownFilter.hidden = knownDecks.length <= 8;
  applyKnownFilter();
  syncKnownDisabled();
}

function applyKnownFilter() {
  const q = ui.knownFilter.value.trim().toLowerCase();
  for (const lab of ui.knownSources.querySelectorAll('.check-row:not(.special)')) {
    lab.hidden = !!q && !lab.dataset.deck.toLowerCase().includes(q);
  }
}

/** "All decks" makes the individual boxes irrelevant. */
function syncKnownDisabled() {
  const all = ui.knownSources.querySelector('input[value="__all__"]');
  for (const input of ui.knownSources.querySelectorAll('input')) {
    if (input.value !== '__all__') input.disabled = !!(all && all.checked);
  }
}

async function loadFields(model, forceAuto = false) {
  const s = app.settings;
  currentFields = model ? await invoke('modelFieldNames', { modelName: model }) : [];
  const pick = (saved, priority, fallbackIdx, avoid) => {
    if (!forceAuto && saved && currentFields.includes(saved)) return saved;
    return autoMatchField(currentFields, priority, avoid) || (fallbackIdx >= 0 ? currentFields[fallbackIdx] || '' : '');
  };
  const word = pick(s.fieldWord, WORD_FIELD_PRIORITY, 0, []);
  const def = pick(s.fieldDef, DEF_FIELD_PRIORITY, currentFields.length > 1 ? 1 : -1, [word]);
  const sent = pick(s.fieldSent, SENT_FIELD_PRIORITY, -1, [word, def]);
  fillSelect(ui.fieldWord, currentFields, word);
  fillSelect(ui.fieldDef, currentFields, def, '(none)');
  fillSelect(ui.fieldSent, currentFields, sent, '(none)');
  s.fieldWord = ui.fieldWord.value;
  s.fieldDef = ui.fieldDef.value;
  s.fieldSent = ui.fieldSent.value;
  app.saveSettings();
}

/** Populate deck, known-source, note-type and field selectors from Anki. */
export async function populateSelectors() {
  const s = app.settings;
  const [decks, models] = await Promise.all([invoke('deckNames'), invoke('modelNames')]);
  decks.sort((a, b) => a.localeCompare(b));
  models.sort((a, b) => a.localeCompare(b));
  fillSelect(ui.deck, decks, s.deck, '— select deck —');
  renderKnownSources(decks);
  const defaultModel = s.model && models.includes(s.model)
    ? s.model
    : (models.find((m) => /japanese|jp|mining|vocab/i.test(m)) || models.find((m) => m === 'Basic') || models[0] || '');
  fillSelect(ui.model, models, defaultModel, '— select note type —');
  s.deck = ui.deck.value;
  const modelChanged = s.model !== ui.model.value;
  s.model = ui.model.value;
  app.saveSettings();
  await loadFields(s.model, modelChanged);
}

/** Test connection, populate selectors, sync known words and daily count. */
export async function connect({ sync = true, quiet = false } = {}) {
  try {
    setStatus('Connecting…');
    let version;
    try {
      version = await invoke('version', {}, 4000);
    } catch (err) {
      if (err.kind !== 'refused') throw err;
      // The site isn't trusted yet. Only pop up Anki's permission dialog when the
      // user asked to connect, not on every page load.
      if (quiet) throw err;
      await requestPermission();
      version = await invoke('version', {}, 4000);
    }
    connected = true;
    setStatus(`Connected (AnkiConnect v${version}).`);
    await populateSelectors();
    await refreshDailyCount();
    if (sync && canSyncKnown()) {
      await syncKnownWords();
    }
    clearInterval(countTimer);
    countTimer = setInterval(refreshDailyCount, 60000);
    app.emit('anki-connected');
    return true;
  } catch (err) {
    connected = false;
    setStatus(err.message, true);
    updateBadge();
    if (!quiet) app.toast(err.message, 'error');
    app.emit('anki-disconnected');
    return false;
  }
}

function setStatus(msg, isError = false) {
  if (!ui.status) return;
  ui.status.textContent = msg;
  ui.status.style.color = isError ? 'var(--danger)' : '';
}

/* ------------------------------------------------------------------------ */
/* Export                                                                    */
/* ------------------------------------------------------------------------ */

/**
 * Add a mined note via AnkiConnect (with duplicate check).
 * @param {{word:string, base?:string, reading?:string, definition:string, sentence:string}} entry
 * @returns {Promise<number>} note id
 */
export async function addMinedNote(entry) {
  const s = app.settings;
  if (!connected) {
    const ok = await connect({ sync: false, quiet: true });
    if (!ok) throw new Error('AnkiConnect is not reachable — use "Queue CSV" instead.');
  }
  if (!s.deck) throw new Error('Choose a Target Export Deck in Settings.');
  if (!s.model) throw new Error('Choose a Note Type in Settings.');
  if (!s.fieldWord) throw new Error('Choose a Target Word Field in Settings.');

  const fields = { [s.fieldWord]: entry.word };
  if (s.fieldDef && s.fieldDef !== s.fieldWord) fields[s.fieldDef] = entry.definition || '';
  if (s.fieldSent && s.fieldSent !== s.fieldWord && s.fieldSent !== s.fieldDef) fields[s.fieldSent] = entry.sentence || '';

  const note = {
    deckName: s.deck,
    modelName: s.model,
    fields,
    options: { allowDuplicate: false, duplicateScope: 'deck' },
    tags: ['jp-miner'],
  };

  const [canAdd] = await invoke('canAddNotes', { notes: [note] });
  if (!canAdd) {
    addLocalKnown(entry.word, entry.base);
    throw new Error(`"${entry.word}" is already in "${s.deck}" (duplicate or empty first field).`);
  }
  const id = await invoke('addNote', { note });
  if (!id) throw new Error('AnkiConnect did not return a note id.');
  ankiWords.add(entry.word);
  if (entry.base) ankiWords.add(entry.base);
  // Mined words become known even if they had been marked unknown.
  if (localUnknown.delete(entry.word) | localUnknown.delete(entry.base)) saveLocalMarks();
  saveJSON(KNOWN_CACHE_KEY, [...ankiWords]);
  rebuildKnown();
  todayCount += 1;
  const key = cardKey(entry.sentence, entry.word);
  if (key) todaySentences.set(key, (todaySentences.get(key) || 0) + 1);
  updateBadge();
  app.emit('note-added', { id, entry });
  return id;
}

/* ------------------------------------------------------------------------ */
/* Triage helpers                                                            */
/* ------------------------------------------------------------------------ */

export async function getTodayNotes() {
  const q = `added:1 ${deckQuery(app.settings.deck)}`.trim();
  const ids = await invoke('findNotes', { query: q });
  if (!ids.length) return [];
  const infos = [];
  for (const batch of chunk(ids, 200)) infos.push(...await invoke('notesInfo', { notes: batch }, 30000));
  return infos.filter(Boolean);
}

export async function updateNoteFields(noteId, fields) {
  return invoke('updateNoteFields', { note: { id: noteId, fields } });
}

export async function deleteNotes(noteIds) {
  const res = await invoke('deleteNotes', { notes: noteIds });
  todayCount = Math.max(0, todayCount - noteIds.length);
  await refreshDailyCount();
  return res;
}

export async function findSuspendedCards() {
  if (!app.settings.deck) throw new Error('Choose a Target Export Deck in Settings first.');
  return invoke('findCards', { query: `${deckQuery(app.settings.deck)} is:suspended` }, 30000);
}

export async function cardsInfo(cardIds) {
  return invoke('cardsInfo', { cards: cardIds }, 60000);
}

export async function unsuspend(cardIds) {
  return invoke('unsuspend', { cards: cardIds });
}

/* ------------------------------------------------------------------------ */
/* CSV queue                                                                 */
/* ------------------------------------------------------------------------ */

export function getQueue() {
  const q = loadJSON(QUEUE_KEY, []);
  return Array.isArray(q) ? q : [];
}

function saveQueue(q) {
  saveJSON(QUEUE_KEY, q);
  app.emit('queue-changed', q);
}

/**
 * Queue an entry for CSV export and mark it known locally.
 * @param {{word:string, base?:string, reading?:string, definition:string, sentence:string}} entry
 */
export function queueCsv(entry) {
  const q = getQueue();
  if (q.some((item) => item.word === entry.word && item.sentence === entry.sentence)) {
    throw new Error(`"${entry.word}" with this sentence is already queued.`);
  }
  q.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    word: entry.word,
    reading: entry.reading || '',
    definition: entry.definition || '',
    sentence: entry.sentence || '',
    date: new Date().toISOString().slice(0, 10),
  });
  saveQueue(q);
  addLocalKnown(entry.word, entry.base);
  return q.length;
}

export function removeQueued(id) {
  saveQueue(getQueue().filter((item) => item.id !== id));
}

export function clearQueue() {
  saveQueue([]);
}

function csvCell(v) {
  return `"${String(v ?? '').replace(/\r?\n/g, '<br>').replace(/"/g, '""')}"`;
}

/**
 * Build an Anki-compatible CSV (Anki 2.1.55+/AnkiDroid 2.16+ header directives).
 */
export function buildCsv(items) {
  const header = [
    '#separator:Comma',
    '#html:true',
    '#tags:jp-miner',
    '#columns:Word,Reading,Definition,Sentence,Date',
  ];
  const rows = items.map((i) => [i.word, i.reading, i.definition, i.sentence, i.date].map(csvCell).join(','));
  return `${header.join('\n')}\n${rows.join('\n')}\n`;
}

export function downloadCsv() {
  const items = getQueue();
  if (!items.length) throw new Error('The CSV queue is empty.');
  const blob = new Blob([buildCsv(items)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `jp-miner-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return items.length;
}

/* ------------------------------------------------------------------------ */
/* Init                                                                      */
/* ------------------------------------------------------------------------ */

export function initAnki(appCtx) {
  app = appCtx;
  const $ = (id) => document.getElementById(id);
  Object.assign(ui, {
    badge: $('cap-badge'),
    status: $('anki-status'),
    url: $('set-anki-url'),
    test: $('anki-test'),
    sync: $('anki-sync'),
    deck: $('set-deck'),
    knownSources: $('known-sources'),
    knownFilter: $('known-filter'),
    excludeSuspended: $('set-known-exclude-suspended'),
    model: $('set-model'),
    fieldWord: $('set-field-word'),
    fieldDef: $('set-field-def'),
    fieldSent: $('set-field-sent'),
    cap: $('set-daily-cap'),
    twoTCap: $('set-2t-cap'),
    oneTInfo: $('one-t-limit'),
    knownCount: $('known-count'),
    markedCount: $('marked-count'),
    markedList: $('marked-list'),
    markedClear: $('marked-clear'),
    key: $('set-anki-key'),
    corsSnippet: $('anki-cors-snippet'),
    copyOrigin: $('anki-copy-origin'),
  });
  const s = app.settings;

  // Restore cached state so the reader works before (or without) Anki.
  ankiWords = new Set(loadJSON(KNOWN_CACHE_KEY, []));
  localKnown = new Set(loadJSON(LOCAL_KNOWN_KEY, []));
  localUnknown = new Set(loadJSON(LOCAL_UNKNOWN_KEY, []));
  ui.url.value = s.ankiUrl;
  ui.cap.value = s.dailyCap;
  ui.twoTCap.value = capLimits().twoT;
  ui.excludeSuspended.checked = !!s.knownExcludeSuspended;
  // Show saved selections even before connecting.
  if (s.deck) fillSelect(ui.deck, [s.deck], s.deck);
  // Older versions stored a single Known Words Source.
  if (!Array.isArray(s.knownSources)) {
    s.knownSources = s.knownSource ? [s.knownSource] : ['__target__'];
    delete s.knownSource;
    app.saveSettings();
  }
  renderKnownSources([]);
  if (s.model) fillSelect(ui.model, [s.model], s.model);
  if (s.fieldWord) fillSelect(ui.fieldWord, [s.fieldWord], s.fieldWord);
  fillSelect(ui.fieldDef, s.fieldDef ? [s.fieldDef] : [], s.fieldDef, '(none)');
  fillSelect(ui.fieldSent, s.fieldSent ? [s.fieldSent] : [], s.fieldSent, '(none)');
  app.on('known-changed', renderMarkedList);
  // Cards mined in another window (e.g. the reader window) count too.
  let lastCountRefresh = 0;
  window.addEventListener('focus', () => {
    if (!connected || Date.now() - lastCountRefresh < 10000) return;
    lastCountRefresh = Date.now();
    refreshDailyCount();
  });
  // Another tab or the reader window marked, mined or synced words: follow it.
  window.addEventListener('storage', (e) => {
    if (![KNOWN_CACHE_KEY, LOCAL_KNOWN_KEY, LOCAL_UNKNOWN_KEY].includes(e.key)) return;
    ankiWords = new Set(loadJSON(KNOWN_CACHE_KEY, []));
    localKnown = new Set(loadJSON(LOCAL_KNOWN_KEY, []));
    localUnknown = new Set(loadJSON(LOCAL_UNKNOWN_KEY, []));
    rebuildKnown();
  });
  ui.markedClear.addEventListener('click', () => {
    if (confirm('Remove all known/unknown marks you set by hand?')) clearLocalKnown();
  });
  rebuildKnown();
  updateBadge();

  ui.key.value = s.ankiKey || '';
  ui.key.addEventListener('change', () => {
    s.ankiKey = ui.key.value.trim();
    app.saveSettings();
    connect();
  });
  const snippet = `"${siteOrigin()}",`;
  ui.corsSnippet.textContent = snippet;
  ui.copyOrigin.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      app.toast('Copied. Paste it inside webCorsOriginList in AnkiConnect\'s config.', 'success');
    } catch {
      const range = document.createRange();
      range.selectNodeContents(ui.corsSnippet);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      app.toast('Press Ctrl+C to copy the selected line.');
    }
  });

  ui.url.addEventListener('change', () => {
    s.ankiUrl = ui.url.value.trim() || 'http://127.0.0.1:8765';
    ui.url.value = s.ankiUrl;
    app.saveSettings();
    connect();
  });
  ui.test.addEventListener('click', () => connect());
  ui.sync.addEventListener('click', async () => {
    if (!connected && !(await connect({ sync: false }))) return;
    await syncKnownWords();
  });
  ui.deck.addEventListener('change', async () => {
    s.deck = ui.deck.value;
    app.saveSettings();
    await refreshDailyCount();
    renderKnownSources(knownDecks);
    if (getKnownSources().includes('__target__') && s.deck) await syncKnownWords();
  });
  ui.knownSources.addEventListener('change', () => {
    s.knownSources = [...ui.knownSources.querySelectorAll('input:checked')].map((i) => i.value);
    app.saveSettings();
    syncKnownDisabled();
    // Ticking several decks in a row triggers one sync.
    clearTimeout(knownSyncTimer);
    knownSyncTimer = setTimeout(() => { if (connected && s.knownSources.length) syncKnownWords(); }, 600);
  });
  ui.knownFilter.addEventListener('input', applyKnownFilter);
  ui.excludeSuspended.addEventListener('change', () => {
    s.knownExcludeSuspended = ui.excludeSuspended.checked;
    app.saveSettings();
    if (connected) syncKnownWords();
  });
  ui.model.addEventListener('change', async () => {
    s.model = ui.model.value;
    app.saveSettings();
    try {
      await loadFields(s.model, true);
    } catch (err) {
      app.toast(err.message, 'error');
    }
  });
  for (const [el, key] of [[ui.fieldWord, 'fieldWord'], [ui.fieldDef, 'fieldDef'], [ui.fieldSent, 'fieldSent']]) {
    el.addEventListener('change', () => {
      s[key] = el.value;
      app.saveSettings();
    });
  }
  ui.cap.addEventListener('change', () => {
    const v = Math.max(1, Math.min(999, parseInt(ui.cap.value, 10) || 20));
    ui.cap.value = v;
    s.dailyCap = v;
    ui.twoTCap.value = capLimits().twoT;
    app.saveSettings();
    updateBadge();
  });
  ui.twoTCap.addEventListener('change', () => {
    const v = parseInt(ui.twoTCap.value, 10);
    s.twoTCap = Number.isFinite(v) ? Math.max(0, v) : 6;
    s.twoTCap = capLimits().twoT; // even and within the daily cap
    ui.twoTCap.value = s.twoTCap;
    app.saveSettings();
    updateBadge();
  });

  // Connect in the background on load; failures are quiet (offline/tablet use is fine).
  connect({ quiet: true });
}

/** Utility for other modules: clean HTML field content into plain text. */
export function fieldText(value) {
  return stripHtml(value).replace(/\s+/g, ' ').trim();
}
