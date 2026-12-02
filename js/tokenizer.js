// js/tokenizer.js
// Client-side Japanese morphological analysis (kuromoji.js + IPADIC), known-word
// comparison and 1T (exactly one unknown target word) sentence detection.

import { deinflect, termsToTry, typeToPos } from './deinflect.js';

export const DIC_PATH = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/dict/';

export const KUROMOJI_URL = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/build/kuromoji.js';

// Tokenization normally runs in a Web Worker (js/tokenizer-worker.js) so the
// dictionary build never blocks the page. If workers are unavailable, kuromoji
// is loaded on the main thread as a last resort.
let worker = null;          // Worker instance when the worker backend is active
let mainTokenizer = null;   // kuromoji tokenizer when the main-thread fallback is active
let ready = false;
let loadingPromise = null;
let requestSeq = 0;
const pending = new Map();  // request id -> {resolve, reject}

const tokenCache = new Map();
const TOKEN_CACHE_MAX = 20000;
const LOAD_TIMEOUT_MS = 90000;

/* ------------------------------------------------------------------------ */
/* Loading                                                                   */
/* ------------------------------------------------------------------------ */

function startWorker() {
  return new Promise((resolve, reject) => {
    let w;
    try {
      w = new Worker(new URL('./tokenizer-worker.js', import.meta.url));
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => fail(`Timed out after ${LOAD_TIMEOUT_MS / 1000}s loading the tokenizer dictionary.`, true), LOAD_TIMEOUT_MS);
    const fail = (message, isDictionaryError = /Dictionary download failed|Timed out/.test(message)) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      w.terminate();
      // A failed dictionary download would fail the same way on the main thread.
      reject(Object.assign(new Error(message), { noFallback: isDictionaryError }));
    };
    w.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === 'ready') {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        w.onmessage = onWorkerMessage;
        w.onerror = onWorkerCrash;
        resolve(w);
      } else if (msg.type === 'error') {
        fail(msg.message);
      }
    };
    w.onerror = (e) => {
      e.preventDefault();
      fail(e.message || 'Tokenizer worker failed to start.');
    };
    w.postMessage({ type: 'init', dicPath: DIC_PATH });
  });
}

function onWorkerMessage(e) {
  const msg = e.data || {};
  if (msg.type !== 'result') return;
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  if (msg.error) p.reject(new Error(msg.error));
  else p.resolve(msg.results);
}

function onWorkerCrash(e) {
  e.preventDefault();
  const err = new Error(e.message || 'Tokenizer worker crashed.');
  for (const p of pending.values()) p.reject(err);
  pending.clear();
}

function injectKuromojiScript(timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (window.kuromoji) { resolve(window.kuromoji); return; }
    let script = document.querySelector('script[data-kuromoji]');
    if (!script) {
      script = document.createElement('script');
      script.src = KUROMOJI_URL;
      script.dataset.kuromoji = '1';
      document.head.appendChild(script);
    }
    const timer = setTimeout(() => reject(new Error('kuromoji.js did not load from the CDN (check your connection or content blockers).')), timeoutMs);
    script.addEventListener('load', () => { clearTimeout(timer); resolve(window.kuromoji); }, { once: true });
    script.addEventListener('error', () => { clearTimeout(timer); script.remove(); reject(new Error('kuromoji.js failed to load from the CDN.')); }, { once: true });
  });
}

/**
 * kuromoji joins dictionary URLs with a path helper that turns "https://host"
 * into "https:/host", which an https page resolves against its own origin
 * (404). Repair such URLs and report failed downloads, which kuromoji misses
 * over HTTP/2 (empty status text). Only kuromoji's malformed URLs are rewritten.
 */
function patchXhrForKuromoji(onFail) {
  const proto = XMLHttpRequest.prototype;
  if (proto.jpMinerPatched) return;
  const open = proto.open;
  proto.open = function patchedOpen(method, url, ...rest) {
    const fixed = typeof url === 'string' ? url.replace(/^(https?):\/(?!\/)/i, '$1://') : url;
    if (fixed !== url || (typeof fixed === 'string' && fixed.startsWith(DIC_PATH))) {
      this.addEventListener('load', () => {
        if (this.status !== 200 && this.status !== 0) onFail(`Dictionary download failed (HTTP ${this.status}) for ${fixed}`);
      });
      this.addEventListener('error', () => onFail(`Dictionary download failed (network error) for ${fixed}`));
    }
    return open.call(this, method, fixed, ...rest);
  };
  proto.jpMinerPatched = true;
}

async function startMainThread() {
  const kuromoji = await injectKuromojiScript();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, built) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve(built);
    };
    const timer = setTimeout(() => finish(new Error(`Timed out after ${LOAD_TIMEOUT_MS / 1000}s loading the tokenizer dictionary.`)), LOAD_TIMEOUT_MS);
    patchXhrForKuromoji((message) => finish(new Error(message)));
    try {
      kuromoji.builder({ dicPath: DIC_PATH }).build(finish);
    } catch (err) {
      finish(err);
    }
  });
}

/**
 * Load the tokenizer once (worker first, main thread as fallback).
 * Subsequent calls return the same promise.
 * @returns {Promise<void>}
 */
export function loadTokenizer() {
  if (ready) return Promise.resolve();
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    try {
      worker = await startWorker();
    } catch (err) {
      if (err.noFallback) throw err;
      console.warn('Tokenizer worker unavailable, falling back to the main thread:', err.message);
      worker = null;
      mainTokenizer = await startMainThread();
    }
    ready = true;
  })().catch((err) => {
    loadingPromise = null;
    throw err;
  });
  return loadingPromise;
}

export function isTokenizerReady() {
  return ready;
}

/** Which backend is active: 'worker', 'main-thread' or 'none'. */
export function tokenizerBackend() {
  if (!ready) return 'none';
  return worker ? 'worker' : 'main-thread';
}

function cacheSet(text, tokens) {
  tokenCache.set(text, tokens);
  if (tokenCache.size > TOKEN_CACHE_MAX) tokenCache.delete(tokenCache.keys().next().value);
}

/**
 * Tokenize text synchronously. With the worker backend the text must have
 * been tokenized beforehand via prepareTexts() (results are cached, LRU).
 * @param {string} text
 * @returns {Array<object>} kuromoji tokens
 */
export function tokenize(text) {
  const cached = tokenCache.get(text);
  if (cached) {
    tokenCache.delete(text);
    tokenCache.set(text, cached);
    return cached;
  }
  if (mainTokenizer) {
    const tokens = mainTokenizer.tokenize(text);
    cacheSet(text, tokens);
    return tokens;
  }
  if (!ready) throw new Error('Tokenizer is not loaded yet.');
  throw new Error('Text was not prepared with prepareTexts() before tokenizing.');
}

/**
 * Tokenize the sentences of the given texts in the background so the sync
 * analysis/render functions can run on them without blocking.
 * @param {string[]} texts
 * @param {{breakOnNewline?:boolean, whole?:boolean}} [opts] whole: treat each text as one sentence
 */
export async function prepareTexts(texts, opts = {}) {
  await loadTokenizer();
  if (!worker) return; // main-thread fallback tokenizes lazily
  const { breakOnNewline = true, whole = false } = opts;
  const needed = new Set();
  for (const t of texts) {
    if (!t) continue;
    if (whole) {
      const s = String(t).trim();
      if (s && !tokenCache.has(s)) needed.add(s);
    } else {
      for (const s of splitSentences(String(t), breakOnNewline)) if (!tokenCache.has(s.text)) needed.add(s.text);
    }
  }
  if (!needed.size) return;
  const list = [...needed];
  const id = ++requestSeq;
  const results = await new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ type: 'tokenize', id, texts: list });
  });
  list.forEach((text, i) => cacheSet(text, results[i]));
}

/* ------------------------------------------------------------------------ */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------ */

export function katakanaToHiragana(str) {
  return String(str || '').replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

export function hiraganaToKatakana(str) {
  return String(str || '').replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
}

/** Strip HTML tags/entities safely (DOMParser never runs scripts or loads images). */
export function stripHtml(html) {
  const s = String(html ?? '');
  if (!/[<&]/.test(s)) return s;
  const doc = new DOMParser().parseFromString(s.replace(/<br\s*\/?>/gi, '\n'), 'text/html');
  return doc.body ? doc.body.textContent || '' : s;
}

/**
 * Normalize an Anki field value into one or more headwords:
 * removes HTML, Anki furigana brackets (食[た]べる), sound tags and splits lists.
 */
export function normalizeHeadwords(value) {
  let s = stripHtml(value);
  s = s.replace(/\[sound:[^\]]*\]/g, '');
  s = s.replace(/\[[^\]]*\]/g, '');           // furigana readings
  s = s.replace(/[（(][^）)]*[）)]/g, '');       // parenthesised notes
  return s
    .split(/[、,，;；/／・\n]/)
    .map((w) => w.replace(/[\s　]+/g, '').trim())
    .filter((w) => w.length > 0 && w.length <= 40);
}

/** Base (dictionary) form of a kuromoji token. */
export function lemma(tok) {
  return tok.basic_form && tok.basic_form !== '*' ? tok.basic_form : tok.surface_form;
}

const CONTENT_POS = new Set(['名詞', '動詞', '形容詞', '副詞']);
// Noun sub-types that are grammar, numbers or suffixes. Proper nouns and
// pronouns are handled separately below.
const EXCLUDED_NOUN_DETAIL = new Set(['数', '非自立', '接尾', '特殊', '接続詞的', '動詞非自立的']);
// Proper nouns that are names of people, places and organisations.
const NAME_DETAIL = new Set(['人名', '地域', '組織']);
// Auxiliary/suffix verbs and adjectives (てしまう, ない-like 非自立 etc.).
const EXCLUDED_PREDICATE_DETAIL = new Set(['非自立', '接尾']);
// Ultra-frequent function-like words that are never mining targets.
const GRAMMAR_LEMMAS = new Set(['する', 'ある', 'いる', 'なる', 'くる', '来る', 'いう', 'おる', 'できる', 'ない']);
// Punctuation / symbols / digits / Latin-only strings are never words to learn.
const NON_WORD_RE = /^[\s\p{P}\p{S}\p{N}A-Za-z　]*$/u;
const HIRAGANA_ONLY_RE = /^[ぁ-ゟ]+$/;
const KANA_ONLY_RE = /^[ぁ-ヿー]+$/;
const KATAKANA_RE = /^[ァ-ヺー]+$/;
const HAS_KANJI_RE = /[㐀-鿿々〆]/;
// Small kana / long-vowel mark can't start a word (ぁん, ーっ, ゃ…).
const BAD_START_RE = /^[ぁぃぅぇぉゃゅょゎっァィゥェォャュョヮッヵヶー]/;

// Headwords of the imported dictionaries (for dictionary-guided fixes).
let dictionaryTerms = new Set();

/** Provide the set of dictionary headwords (empty when no local dictionary). */
export function setDictionaryTerms(terms) {
  dictionaryTerms = terms instanceof Set ? terms : new Set(terms);
}

export function hasDictionaryTerm(term) {
  return dictionaryTerms.has(term);
}

// Words the user explicitly marked unknown ("Make unknown"): always counted
// as content words, whatever their part of speech.
let forcedUnknown = new Set();

/** Provide the set of words the user forced to be unknown. */
export function setForcedUnknown(words) {
  forcedUnknown = words instanceof Set ? words : new Set(words);
}

/* ---- Names (JMnedict and the user's own list) ---- */

// Headwords of the names dictionaries (JMnedict), kept apart from vocabulary.
let nameTerms = new Set();
// Names the user added ("This is a name") / rejected ("Not a name").
let customNames = new Set();
let notNames = new Set();
const MAX_NAME_TOKENS = 4;
const NAME_TEXT_RE = /^[\p{Script=Han}々〆ヶァ-ヺー・]+$/u;
// Honorifics after a name: さん/くん/ちゃん/様/氏 are tagged 接尾/人名 by IPADIC.
const HONORIFIC_WORDS = new Set(['さん', 'くん', '君', 'ちゃん', '様', 'さま', 'たん', '氏', '殿', '嬢', '先輩', '先生', 'センパイ', 'はん']);
// Family, role and title words that take さん/様 but aren't names, even where
// JMnedict also lists them as a surname (大家さん, 王子様, 姫様).
const NOT_NAME_BEFORE_HONORIFIC = new Set([
  '母', '父', '兄', '姉', '弟', '妹', '祖母', '祖父', '叔母', '叔父', '伯母', '伯父', '奥', '嫁', '婆', '爺', '娘', '息子', '孫',
  '皆', '王', '神', '仏', '客', '旦那', '坊', '主', '主人', '奥方', '若', '殿', '姫', '王子', '王女', '女王', '皇子', '皇女', '姫君',
  '大家', '女将', '親分', '親方', '師匠', '社長', '部長', '課長', '店長', '店員', '院長', '校長', '会長', '隊長', '艦長', '船長',
  '刑事', '警部', '博士', '先生', '先輩', '魔王', '勇者', '聖女', '陛下', '殿下', '閣下', '兄貴', '姉貴', '赤', '赤ちゃん',
]);

/** Provide the names dictionary's headwords (empty when none is imported or enabled). */
export function setNameTerms(terms) {
  nameTerms = terms instanceof Set ? terms : new Set(terms);
}

/** Provide the user's own name list and rejected names. */
export function setNameOverrides(names, rejected) {
  customNames = new Set(names || []);
  notNames = new Set(rejected || []);
}

export function hasNameTerm(term) {
  return nameTerms.has(term) || customNames.has(term);
}

function isHonorific(t) {
  if (!t) return false;
  if (t.pos === '名詞' && t.pos_detail_1 === '接尾' && t.pos_detail_2 === '人名') return true;
  return HONORIFIC_WORDS.has(t.surface_form);
}

/** A token that can be (part of) a name: kanji/katakana only. */
function nameablePiece(t) {
  return NAME_TEXT_RE.test(t.surface_form) && t.pos !== '記号' && !(t.pos === '名詞' && t.pos_detail_1 === '数');
}

/** A vocabulary word (dictionary headword, or a word IPADIC knows that isn't a proper noun). */
function isVocab(text, run) {
  if (dictionaryTerms.has(text)) return true;
  if (run.length === 1) {
    const t = run[0].t;
    if (dictionaryTerms.has(lemma(t))) return true;
    return t.word_type === 'KNOWN' && !isProperNoun(t);
  }
  // Without a dictionary match, a run of ordinary words is a compound (運転+手), not a name.
  return !dictionaryTerms.size && run.every((x) => x.t.word_type === 'KNOWN' && !isProperNoun(x.t));
}

/**
 * Longest name starting at item i, joining up to MAX_NAME_TOKENS pieces
 * (比企+谷 → 比企谷). Vocabulary wins over names (桜 is a word), except right
 * before an honorific (桜さん). Unknown words before an honorific are names
 * even without a names dictionary (ユウキくん).
 * @returns {{end:number, name:string}|null}
 */
function matchName(items, i) {
  if (!nameablePiece(items[i].t)) return null;
  const prev = items[i - 1] && items[i - 1].t;
  const afterPrefix = prev && prev.pos === '接頭詞' && /^[おご御]$/.test(prev.surface_form);
  let last = i;
  while (last + 1 < items.length && last + 1 - i < MAX_NAME_TOKENS && nameablePiece(items[last + 1].t)
    && !isHonorific(items[last + 1].t) && items[last + 1].local === items[last].local + items[last].surface.length) last += 1;
  for (let j = last; j >= i; j--) {
    const run = items.slice(i, j + 1);
    const name = run.map((x) => x.surface).join('');
    if (notNames.has(name) || forcedUnknown.has(name)) continue;
    if (customNames.has(name)) return { end: j, name };
    const honorific = !afterPrefix && isHonorific(items[j + 1] && items[j + 1].t) && !NOT_NAME_BEFORE_HONORIFIC.has(name);
    const vocab = isVocab(name, run);
    if (nameTerms.has(name) && (!vocab || honorific)) return { end: j, name };
    if (honorific && !vocab) return { end: j, name };
    if (j === i && isProperNoun(run[0].t) && NAME_DETAIL.has(run[0].t.pos_detail_2)) return { end: j, name };
  }
  return null;
}

export function isProperNoun(tok) {
  return tok.pos === '名詞' && tok.pos_detail_1 === '固有名詞';
}

/** Junk produced by kuromoji for text missing from its dictionary (ぁん, ー, stray kana). */
function isJunkToken(tok) {
  const surface = tok.surface_form;
  if (BAD_START_RE.test(surface)) return true;
  if (tok.word_type === 'UNKNOWN') {
    // Unknown katakana runs of 2+ chars are usually loanwords; keep those.
    if (surface.length < 2 || !KATAKANA_RE.test(surface)) return true;
  }
  // One hiragana character on its own isn't a word (く, い, かっ's pieces…).
  if ((tok.pos === '動詞' || tok.pos === '形容詞') && surface.length === 1 && HIRAGANA_ONLY_RE.test(surface)) return true;
  return false;
}

/** True for content words (nouns, verbs, adjectives, adverbs) that can be mining targets. */
export function isContentWord(tok) {
  if (NON_WORD_RE.test(tok.surface_form)) return false;
  if (forcedUnknown.size && wordForms(tok).some((f) => forcedUnknown.has(f))) return true;
  if (!CONTENT_POS.has(tok.pos)) return false;
  if (isJunkToken(tok)) return false;
  if (tok.pos === '名詞') {
    // Suffixes and dependent nouns written in kana are grammar (さん, こと,
    // の); in kanji they are vocabulary worth learning (歳, 頃, 様, 事).
    const kanjiSuffix = (tok.pos_detail_1 === '接尾' || tok.pos_detail_1 === '非自立') && HAS_KANJI_RE.test(tok.surface_form);
    if (EXCLUDED_NOUN_DETAIL.has(tok.pos_detail_1) && !kanjiSuffix) return false;
    // Pronouns: 俺 / 彼女 / 貴方 are words to learn; これ / それ / なん are grammar.
    if (tok.pos_detail_1 === '代名詞' && !HAS_KANJI_RE.test(tok.surface_form)) return false;
    if (tok.pos_detail_1 === '固有名詞') {
      // Names of people/places/organisations are skipped. Other "proper nouns"
      // are often IPADIC mislabels (キモ, slang); count them if the dictionary has them.
      if (NAME_DETAIL.has(tok.pos_detail_2)) return false;
      if (!dictionaryTerms.has(tok.surface_form) && !dictionaryTerms.has(lemma(tok))) return false;
    }
  }
  if ((tok.pos === '動詞' || tok.pos === '形容詞') && EXCLUDED_PREDICATE_DETAIL.has(tok.pos_detail_1)) return false;
  if (GRAMMAR_LEMMAS.has(lemma(tok))) return false;
  return true;
}

/** True if a token should be a clickable lookup target (anything but symbols/whitespace). */
export function isClickable(tok) {
  if (tok.pos === '記号') return false;
  return !NON_WORD_RE.test(tok.surface_form);
}

/** Candidate spellings used for known-word comparison. */
export function wordForms(tok) {
  const base = lemma(tok);
  const forms = new Set([base, tok.surface_form, katakanaToHiragana(base)]);
  return [...forms].filter(Boolean);
}

function isKnownToken(tok, knownSet, exclude) {
  const forms = wordForms(tok);
  if (exclude && forms.some((f) => exclude.has(f))) return false;
  return forms.some((f) => knownSet.has(f));
}

/* ------------------------------------------------------------------------ */
/* Sentences                                                                 */
/* ------------------------------------------------------------------------ */

const ENDERS = new Set(['。', '！', '？', '!', '?', '．', '‼', '⁉']);
const TRAILERS = new Set(['」', '』', '）', ')', '】', '〉', '》', '〕', '"', '”', '’', '…', '‥', '～', '〜']);

/**
 * Split text into sentences, keeping terminators and closing brackets.
 * @param {string} text
 * @param {boolean} [breakOnNewline=true]
 * @returns {Array<{text:string,start:number,end:number}>}
 */
export function splitSentences(text, breakOnNewline = true) {
  const out = [];
  const n = text.length;
  let start = 0;
  const push = (s, e) => {
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) out.push({ text: text.slice(s, e), start: s, end: e });
  };
  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (breakOnNewline && ch === '\n') {
      push(start, i);
      i += 1;
      start = i;
      continue;
    }
    if (ENDERS.has(ch)) {
      let j = i + 1;
      while (j < n && (ENDERS.has(text[j]) || TRAILERS.has(text[j]))) j++;
      push(start, j);
      start = j;
      i = j;
      continue;
    }
    i += 1;
  }
  push(start, n);
  return out;
}

/* ------------------------------------------------------------------------ */
/* Analysis                                                                  */
/* ------------------------------------------------------------------------ */

/* ------------------------------------------------------------------------ */
/* Phrases (multi-word expressions)                                          */
/* ------------------------------------------------------------------------ */

// kuromoji splits idioms such as 過ぎたるは猶及ばざるが如し into words. Phrases
// from the imported dictionaries and the user's own list are merged back into
// one unit so they are underlined, counted, looked up and mined as one word.
let phraseSet = new Set();
let maxPhraseLength = 0;
const MAX_PHRASE_TOKENS = 12;

/** Replace the phrase list (dictionary expressions + custom phrases). */
export function setPhrases(phrases) {
  phraseSet = new Set();
  maxPhraseLength = 0;
  for (const p of phrases) {
    const t = String(p || '').trim();
    if (t.length < 2) continue;
    phraseSet.add(t);
    if (t.length > maxPhraseLength) maxPhraseLength = t.length;
  }
}

export function hasPhrase(text) {
  return phraseSet.has(text);
}

/**
 * Longest phrase starting at item i: either the joined surfaces, or the joined
 * surfaces with the last word in dictionary form (so 如し / 如き both match).
 * @returns {{end:number, phrase:string}|null}
 */
function matchPhrase(items, i) {
  if (!phraseSet.size) return null;
  let match = null;
  let acc = '';
  for (let j = i; j < items.length && j - i < MAX_PHRASE_TOKENS; j++) {
    const withBase = acc + lemma(items[j].t);
    acc += items[j].surface;
    if (acc.length > maxPhraseLength + 4) break;
    if (j === i) continue;
    if (phraseSet.has(acc)) match = { end: j, phrase: acc };
    else if (phraseSet.has(withBase)) match = { end: j, phrase: withBase };
  }
  return match;
}

/* ------------------------------------------------------------------------ */
/* Dictionary-guided fixes for kuromoji mis-segmentation                     */
/* ------------------------------------------------------------------------ */

// IPADIC lacks slang and many newer words, so e.g. キモく comes out as
// キモ (proper noun "liver") + く (nonsense adjective). At such suspicious spots,
// join the following tokens, deinflect them (キモく → キモい) and keep the
// longest run that is a real dictionary word. Ordinary words are never touched.
const MAX_FIX_TOKENS = 5;
const STRAY_KANA = new Set(['い', 'く', 'かっ', 'け', 'さ', 'き', 'ぇ', 'っ']);

function isStrayKana(t) {
  if (!t) return false;
  const surface = t.surface_form;
  if (BAD_START_RE.test(surface)) return true;
  return STRAY_KANA.has(surface) && ['名詞', '動詞', '形容詞', '助動詞'].includes(t.pos);
}

function isSuspicious(items, i) {
  const t = items[i].t;
  const surface = items[i].surface;
  if (NON_WORD_RE.test(surface)) return false;
  if (t.word_type === 'UNKNOWN') return true;
  if (isProperNoun(t) && KANA_ONLY_RE.test(surface)) return true;
  return isStrayKana(items[i + 1] && items[i + 1].t);
}

/** @returns {{end:number, term:string, type:string|null}|null} */
function matchDictionaryFix(items, i) {
  if (!dictionaryTerms.size || !isSuspicious(items, i)) return null;
  const last = Math.min(items.length - 1, i + MAX_FIX_TOKENS - 1);
  for (let j = last; j > i; j--) {
    const run = items.slice(i, j + 1);
    if (run.some((x) => NON_WORD_RE.test(x.surface))) continue;
    const text = run.map((x) => x.surface).join('');
    for (const cand of deinflect(text)) {
      for (const term of termsToTry(cand)) {
        if (term !== items[i].surface && dictionaryTerms.has(term)) return { end: j, term, type: cand.type };
      }
    }
  }
  return null;
}

/**
 * IPADIC sometimes tags a verb stem as a noun (咲き in 咲き散る). If the
 * surface isn't a dictionary word itself but is the stem of one, return the verb.
 */
function stemVerbBase(t) {
  const surface = t.surface_form;
  if (!dictionaryTerms.size || t.pos !== '名詞' || dictionaryTerms.has(surface)) return '';
  if (!HAS_KANJI_RE.test(surface) || !/[\u3041-\u3096]$/.test(surface)) return '';
  for (const cand of deinflect(surface)) {
    if (cand.rare || !cand.reasons.length || !/^v/.test(cand.type || '')) continue;
    const term = termsToTry(cand).find((x) => dictionaryTerms.has(x));
    if (term) return term;
  }
  return '';
}

// Conjugation tail that belongs to the preceding verb/adjective for display
// and lookups (悩み抜い|て, 食べ|させ|られ|た, 読ん|で|い|た), like Yomitan's
// deinflected match. Copulas and sentence-final forms stay separate.
const TAIL_AUX = new Set(['た', 'ます', 'ない', 'ぬ', 'ん', 'う', 'よう', 'たい', 'れる', 'られる', 'せる', 'させる', 'まい', 'たがる']);
const TAIL_PARTICLES = new Set(['て', 'で', 'ちゃ', 'じゃ', 'ば', 'たり', 'だり']);
const TAIL_VERBS = new Set(['いる', 'おる', 'しまう', 'ちゃう', 'じゃう', 'ちまう', 'れる', 'られる', 'せる', 'させる', 'がる']);

function isInflectionTail(t) {
  const base = lemma(t);
  if (t.pos === '助動詞') return TAIL_AUX.has(base);
  if (t.pos === '助詞') return t.pos_detail_1 === '接続助詞' && TAIL_PARTICLES.has(t.surface_form);
  if (t.pos === '動詞') return (t.pos_detail_1 === '非自立' || t.pos_detail_1 === '接尾') && TAIL_VERBS.has(base);
  if (t.pos === '形容詞') return t.pos_detail_1 === '非自立' && base === 'ない';
  return false;
}

function isKnownForms(forms, knownSet, exclude) {
  if (exclude && forms.some((f) => exclude.has(f))) return false;
  return forms.some((f) => knownSet.has(f));
}

function analyzeSpan(span, knownSet, exclude, noPhrases = false) {
  const raw = tokenize(span.text);
  // Locate each token in the sentence.
  const items = [];
  let cursor = 0;
  for (const t of raw) {
    const surface = t.surface_form;
    const idx = span.text.indexOf(surface, cursor);
    const local = idx >= 0 ? idx : cursor;
    cursor = local + surface.length;
    items.push({ t, surface, local });
  }

  const tokens = [];
  const unknownLemmas = new Set();
  for (let i = 0; i < items.length;) {
    const m = noPhrases ? null : matchPhrase(items, i);
    if (m) {
      const run = items.slice(i, m.end + 1);
      const surface = run.map((x) => x.surface).join('');
      const unknown = !isKnownForms([m.phrase, surface, katakanaToHiragana(m.phrase)], knownSet, exclude);
      if (unknown) unknownLemmas.add(m.phrase);
      tokens.push({
        surface,
        base: m.phrase,
        reading: run.map((x) => (x.t.reading && x.t.reading !== '*' ? katakanaToHiragana(x.t.reading) : x.surface)).join(''),
        pos: '連語',
        posDetail: '',
        start: span.start + run[0].local,
        end: span.start + run[run.length - 1].local + run[run.length - 1].surface.length,
        isContent: true,
        isUnknown: unknown,
        isProper: false,
        isPhrase: true,
        clickable: true,
        isTarget: false,
        isTarget2: false,
      });
      i = m.end + 1;
      continue;
    }
    const nm = matchName(items, i);
    if (nm) {
      const run = items.slice(i, nm.end + 1);
      tokens.push({
        surface: nm.name,
        base: nm.name,
        reading: run.map((x) => (x.t.reading && x.t.reading !== '*' ? katakanaToHiragana(x.t.reading) : katakanaToHiragana(x.surface))).join(''),
        pos: '名詞',
        posDetail: '固有名詞',
        start: span.start + run[0].local,
        end: span.start + run[run.length - 1].local + run[run.length - 1].surface.length,
        isContent: false,
        isUnknown: false,
        isProper: true,
        isName: true,
        isPhrase: false,
        clickable: true,
        isTarget: false,
        isTarget2: false,
      });
      i = nm.end + 1;
      continue;
    }
    const fix = matchDictionaryFix(items, i);
    if (fix) {
      const run = items.slice(i, fix.end + 1);
      const surface = run.map((x) => x.surface).join('');
      const content = !GRAMMAR_LEMMAS.has(fix.term);
      const unknown = content && !isKnownForms([fix.term, surface, katakanaToHiragana(fix.term)], knownSet, exclude);
      if (unknown) unknownLemmas.add(fix.term);
      tokens.push({
        surface,
        base: fix.term,
        reading: run.map((x) => (x.t.reading && x.t.reading !== '*' ? katakanaToHiragana(x.t.reading) : katakanaToHiragana(x.surface))).join(''),
        pos: fix.type ? typeToPos(fix.type) : (/い$/.test(fix.term) && fix.term !== surface ? '形容詞' : '名詞'),
        posDetail: '',
        start: span.start + run[0].local,
        end: span.start + run[run.length - 1].local + run[run.length - 1].surface.length,
        isContent: content,
        isUnknown: unknown,
        isProper: false,
        isPhrase: false,
        clickable: true,
        isTarget: false,
        isTarget2: false,
      });
      i = fix.end + 1;
      continue;
    }
    const { t, local } = items[i];
    let { surface } = items[i];
    let reading = t.reading && t.reading !== '*' ? katakanaToHiragana(t.reading) : '';
    // Absorb the conjugation tail into verbs and adjectives.
    let last = i;
    if (t.pos === '動詞' || t.pos === '形容詞') {
      while (last + 1 < items.length && isInflectionTail(items[last + 1].t)
        && items[last + 1].local === items[last].local + items[last].surface.length) {
        last += 1;
        const x = items[last];
        surface += x.surface;
        if (reading) reading += x.t.reading && x.t.reading !== '*' ? katakanaToHiragana(x.t.reading) : katakanaToHiragana(x.surface);
      }
    }
    const content = isContentWord(t);
    const verbBase = stemVerbBase(t);
    const base = verbBase || lemma(t);
    const unknown = content && (verbBase
      ? !isKnownForms([verbBase, surface, katakanaToHiragana(verbBase)], knownSet, exclude)
      : !isKnownToken(t, knownSet, exclude));
    if (unknown) unknownLemmas.add(base);
    tokens.push({
      surface,
      base,
      reading,
      pos: verbBase ? '動詞' : t.pos,
      posDetail: t.pos_detail_1,
      start: span.start + local,
      end: span.start + local + surface.length,
      isContent: content,
      isUnknown: unknown,
      isProper: isProperNoun(t),
      isPhrase: false,
      clickable: isClickable(t),
      isTarget: false,
      isTarget2: false,
    });
    i = last + 1;
  }
  const clauses = splitClauses(span, tokens);
  return {
    text: span.text,
    start: span.start,
    end: span.end,
    tokens,
    clauses,
    unknownLemmas: [...unknownLemmas],
    unknownCount: unknownLemmas.size,
    is1T: clauses.some((c) => c.is1T),
    is2T: clauses.some((c) => c.is2T),
  };
}

/* ------------------------------------------------------------------------ */
/* Clauses                                                                   */
/* ------------------------------------------------------------------------ */

// 1T/2T is judged per clause (split at commas and similar), so one unknown
// word in a long sentence still makes its clause 1T. Cards keep the whole sentence.
const CLAUSE_DELIM_RE = /^[、，,､；;：:]+$/;
// Characters that don't count toward a clause's length.
const CLAUSE_NOISE_RE = /[\s、，,､；;：:。．.！？!?…‥・「」『』（）()［］[\]〈〉《》【】〔〕“”"'‘’〜～ー―─]/gu;
const MIN_CLAUSE_CHARS = 6;

/**
 * Split an analyzed sentence into clauses and mark 1T/2T per clause.
 * Clauses shorter than MIN_CLAUSE_CHARS (しかし、 / ふと、 / その時、) join the
 * next clause; a short last clause joins the previous one.
 */
/**
 * Clause ranges of `text` (offsets relative to it) from the given split points:
 * pieces shorter than MIN_CLAUSE_CHARS join the next piece, a short last piece
 * joins the previous one.
 */
function mergeClauses(text, cuts) {
  const bounds = [0, ...cuts, text.length];
  const raw = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const start = bounds[i];
    const end = bounds[i + 1];
    if (end > start && text.slice(start, end).trim()) raw.push({ start, end });
  }
  if (!raw.length) raw.push({ start: 0, end: text.length });
  const size = (c) => text.slice(c.start, c.end).replace(CLAUSE_NOISE_RE, '').length;
  const merged = [];
  let pending = null;
  for (const c of raw) {
    pending = pending ? { start: pending.start, end: c.end } : { ...c };
    if (size(pending) >= MIN_CLAUSE_CHARS) { merged.push(pending); pending = null; }
  }
  if (pending) {
    if (merged.length) merged[merged.length - 1].end = pending.end;
    else merged.push(pending);
  }
  merged[0].start = 0;
  merged[merged.length - 1].end = text.length;
  return merged;
}

const CLAUSE_DELIM_CHARS_RE = /[、，,､；;：:]+/g;

/**
 * Clause ranges of plain text, without the tokenizer (used to count today's
 * cards per clause). Same rules as the highlighting.
 * @returns {Array<{start:number,end:number}>}
 */
export function clauseSpans(text) {
  const t = String(text || '');
  const cuts = [];
  for (const m of t.matchAll(CLAUSE_DELIM_CHARS_RE)) cuts.push(m.index + m[0].length);
  return mergeClauses(t, cuts.filter((c) => c < t.length));
}

function splitClauses(span, tokens) {
  const cuts = [];
  for (const tk of tokens) if (CLAUSE_DELIM_RE.test(tk.surface)) cuts.push(tk.end - span.start);
  const merged = mergeClauses(span.text, cuts).map((c) => ({ start: c.start + span.start, end: c.end + span.start }));

  const clauses = merged.map((c) => ({ start: c.start, end: c.end, tokens: [] }));
  let ci = 0;
  for (const tk of tokens) {
    while (ci + 1 < clauses.length && tk.start >= clauses[ci + 1].start) ci++;
    tk.clause = ci;
    clauses[ci].tokens.push(tk);
  }
  for (const c of clauses) {
    const unknown = new Set(c.tokens.filter((tk) => tk.isUnknown).map((tk) => tk.base));
    // 1T/2T need context: a clause that is only the unknown word(s), like
    // 「女々しい」, says nothing the card's word doesn't, so it isn't highlighted.
    const hasContext = c.tokens.some((tk) => (tk.isContent || tk.isProper) && !tk.isUnknown);
    c.unknownLemmas = [...unknown];
    c.is1T = hasContext && unknown.size === 1;
    c.is2T = hasContext && unknown.size === 2;
    for (const tk of c.tokens) {
      if (!tk.isUnknown) continue;
      if (c.is1T) tk.isTarget = true;
      if (c.is2T) tk.isTarget2 = true;
    }
    delete c.tokens;
  }
  return clauses;
}

/** The clause of an analyzed sentence that contains a page/text offset. */
export function clauseAt(s, offset) {
  const list = s.clauses || [];
  for (let i = list.length - 1; i >= 0; i--) if (offset >= list[i].start) return list[i];
  return list[0] || s;
}

/**
 * Analyze a block of text: sentence split + token classification.
 * @param {string} text
 * @param {Set<string>} knownSet
 * @param {{breakOnNewline?:boolean, exclude?:Set<string>|null}} [opts]
 */
export function analyzeText(text, knownSet, opts = {}) {
  const { breakOnNewline = true, exclude = null } = opts;
  return splitSentences(text, breakOnNewline).map((s) => analyzeSpan(s, knownSet, exclude));
}

/**
 * Analyze one sentence as a single unit (no further splitting).
 * @param {string} sentence
 * @param {Set<string>} knownSet
 * @param {{exclude?:Set<string>|null}} [opts]
 */
export function analyzeSentence(sentence, knownSet, opts = {}) {
  const text = String(sentence || '').trim();
  return analyzeSpan({ text, start: 0, end: text.length }, knownSet, opts.exclude || null, !!opts.noPhrases);
}

/* ------------------------------------------------------------------------ */
/* Rendering                                                                 */
/* ------------------------------------------------------------------------ */

/**
 * Create the span element for one token (or a slice of it).
 * @param {object} tok analyzed token
 * @param {string} text visible text (may be a slice of tok.surface)
 * @param {object} sentence analyzed sentence the token belongs to
 * @param {boolean} [markSentence=false] add sent-1t class on the token itself (PDF layer)
 */
export function createTokenElement(tok, text, sentence, markSentence = false) {
  const span = document.createElement('span');
  span.textContent = text;
  if (tok.clickable) {
    span.className = 'tok';
    if (tok.isUnknown) span.classList.add('tok-unknown');
    if (tok.isTarget) span.classList.add('tok-target');
    if (tok.isTarget2) span.classList.add('tok-target2');
    if (tok.isPhrase) span.classList.add('tok-phrase');
    if (tok.isName) span.classList.add('tok-name');
    span.dataset.base = tok.base;
    span.dataset.offset = String(tok.start - sentence.start);
    span.dataset.surface = tok.surface;
    if (tok.reading) span.dataset.reading = tok.reading;
    span.dataset.pos = tok.pos;
    span.dataset.sentence = sentence.text;
  }
  if (markSentence) {
    const c = (sentence.clauses && sentence.clauses[tok.clause]) || sentence;
    if (c.is1T) span.classList.add('sent-1t');
    else if (c.is2T) span.classList.add('sent-2t');
  }
  return span;
}

/** ' sent-1t' / ' sent-2t' / '' for an analyzed sentence. */
export function sentenceClass(s) {
  return s.is1T ? ' sent-1t' : s.is2T ? ' sent-2t' : '';
}

/**
 * The span for one analyzed sentence. With several clauses, each clause gets
 * its own span, and only 1T/2T clauses are highlighted.
 * @param {object} s analyzed sentence (offsets into `text`)
 * @param {string} text
 */
export function renderSentenceSpan(s, text) {
  const clauses = s.clauses && s.clauses.length ? s.clauses : [s];
  const sEl = document.createElement('span');
  sEl.className = `sentence${clauses.length === 1 ? sentenceClass(clauses[0]) : ''}`;
  sEl.dataset.sentence = s.text;
  sEl.dataset.unknown = String(s.unknownCount);
  for (const c of clauses) {
    let box = sEl;
    if (clauses.length > 1) {
      box = document.createElement('span');
      box.className = `clause${sentenceClass(c)}`;
      box.dataset.sentence = s.text;
      sEl.appendChild(box);
    }
    let inner = c.start;
    for (const tok of s.tokens) {
      if (tok.start < c.start || tok.start >= c.end) continue;
      if (tok.start > inner) box.appendChild(document.createTextNode(text.slice(inner, tok.start)));
      if (tok.clickable) box.appendChild(createTokenElement(tok, tok.surface, s));
      else box.appendChild(document.createTextNode(tok.surface));
      inner = tok.end;
    }
    if (c.end > inner) box.appendChild(document.createTextNode(text.slice(inner, c.end)));
  }
  return sEl;
}

/**
 * Render text into a DocumentFragment with sentence and token spans.
 * Unknown content words get .tok-unknown. 1T/2T is judged per clause: a clause
 * with exactly one unknown word gets .sent-1t and that word .tok-target (two
 * unknown words: .sent-2t and .tok-target2).
 * @param {string} text
 * @param {Set<string>} knownSet
 * @param {{breakOnNewline?:boolean, exclude?:Set<string>|null}} [opts]
 * @returns {DocumentFragment}
 */
export function renderAnnotated(text, knownSet, opts = {}) {
  const frag = document.createDocumentFragment();
  const sentences = analyzeText(text, knownSet, opts);
  let cursor = 0;
  for (const s of sentences) {
    if (s.start > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, s.start)));
    frag.appendChild(renderSentenceSpan(s, text));
    cursor = s.end;
  }
  if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
  return frag;
}

/** Plain (non-annotated) fallback rendering while the tokenizer loads. */
export function renderPlain(text) {
  const frag = document.createDocumentFragment();
  frag.appendChild(document.createTextNode(text));
  return frag;
}

/* ------------------------------------------------------------------------ */
/* Async (non-blocking) variants                                             */
/* ------------------------------------------------------------------------ */

/** analyzeText after tokenizing in the background. */
export async function analyzeTextAsync(text, knownSet, opts = {}) {
  await prepareTexts([text], { breakOnNewline: opts.breakOnNewline ?? true });
  return analyzeText(text, knownSet, opts);
}

/** analyzeSentence after tokenizing in the background. */
export async function analyzeSentenceAsync(sentence, knownSet, opts = {}) {
  await prepareTexts([sentence], { whole: true });
  return analyzeSentence(sentence, knownSet, opts);
}

/** renderAnnotated after tokenizing in the background. */
export async function renderAnnotatedAsync(text, knownSet, opts = {}) {
  await prepareTexts([text], { breakOnNewline: opts.breakOnNewline ?? true });
  return renderAnnotated(text, knownSet, opts);
}
