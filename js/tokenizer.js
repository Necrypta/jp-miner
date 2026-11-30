// js/tokenizer.js
// Client-side Japanese morphological analysis (kuromoji.js + IPADIC), known-word
// comparison and 1T (exactly one unknown target word) sentence detection.

export const DIC_PATH = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/dict/';

let tokenizer = null;
let loadingPromise = null;

const tokenCache = new Map();
const TOKEN_CACHE_MAX = 4000;

/* ------------------------------------------------------------------------ */
/* Loading                                                                   */
/* ------------------------------------------------------------------------ */

function waitForKuromojiGlobal(timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (window.kuromoji) { resolve(window.kuromoji); return; }
    const started = Date.now();
    const timer = setInterval(() => {
      if (window.kuromoji) {
        clearInterval(timer);
        resolve(window.kuromoji);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('kuromoji.js did not load from the CDN (check your connection or content blockers).'));
      }
    }, 50);
  });
}

/**
 * Load the kuromoji tokenizer once. Subsequent calls return the same promise.
 * @returns {Promise<object>} kuromoji tokenizer instance
 */
export function loadTokenizer() {
  if (tokenizer) return Promise.resolve(tokenizer);
  if (loadingPromise) return loadingPromise;
  loadingPromise = waitForKuromojiGlobal().then((kuromoji) => new Promise((resolve, reject) => {
    kuromoji.builder({ dicPath: DIC_PATH }).build((err, built) => {
      if (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      tokenizer = built;
      resolve(built);
    });
  })).catch((err) => {
    loadingPromise = null;
    throw err;
  });
  return loadingPromise;
}

export function isTokenizerReady() {
  return tokenizer !== null;
}

/**
 * Tokenize text with kuromoji (results are cached, LRU).
 * @param {string} text
 * @returns {Array<object>} raw kuromoji tokens
 */
export function tokenize(text) {
  if (!tokenizer) throw new Error('Tokenizer is not loaded yet.');
  const cached = tokenCache.get(text);
  if (cached) {
    tokenCache.delete(text);
    tokenCache.set(text, cached);
    return cached;
  }
  const tokens = tokenizer.tokenize(text);
  tokenCache.set(text, tokens);
  if (tokenCache.size > TOKEN_CACHE_MAX) tokenCache.delete(tokenCache.keys().next().value);
  return tokens;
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
// Noun sub-types that are grammar, numbers, names, pronouns or suffixes.
const EXCLUDED_NOUN_DETAIL = new Set(['固有名詞', '数', '非自立', '代名詞', '接尾', '特殊', '接続詞的', '動詞非自立的']);
// Auxiliary/suffix verbs and adjectives (てしまう, ない-like 非自立 etc.).
const EXCLUDED_PREDICATE_DETAIL = new Set(['非自立', '接尾']);
// Ultra-frequent function-like verbs that are never mining targets.
const GRAMMAR_LEMMAS = new Set(['する', 'ある', 'いる', 'なる', 'くる', '来る', 'いう', 'おる', 'できる']);
// Punctuation / symbols / digits / Latin-only strings are never words to learn.
const NON_WORD_RE = /^[\s\p{P}\p{S}\p{N}A-Za-z　]*$/u;

export function isProperNoun(tok) {
  return tok.pos === '名詞' && tok.pos_detail_1 === '固有名詞';
}

/** True for content words (nouns, verbs, adjectives, adverbs) that can be mining targets. */
export function isContentWord(tok) {
  if (!CONTENT_POS.has(tok.pos)) return false;
  if (tok.pos === '名詞' && EXCLUDED_NOUN_DETAIL.has(tok.pos_detail_1)) return false;
  if ((tok.pos === '動詞' || tok.pos === '形容詞') && EXCLUDED_PREDICATE_DETAIL.has(tok.pos_detail_1)) return false;
  if (NON_WORD_RE.test(tok.surface_form)) return false;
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

function analyzeSpan(span, knownSet, exclude) {
  const raw = tokenize(span.text);
  const tokens = [];
  const unknownLemmas = new Set();
  let cursor = 0;
  for (const t of raw) {
    const surface = t.surface_form;
    const idx = span.text.indexOf(surface, cursor);
    const local = idx >= 0 ? idx : cursor;
    cursor = local + surface.length;
    const content = isContentWord(t);
    const unknown = content && !isKnownToken(t, knownSet, exclude);
    const base = lemma(t);
    if (unknown) unknownLemmas.add(base);
    tokens.push({
      surface,
      base,
      reading: t.reading && t.reading !== '*' ? katakanaToHiragana(t.reading) : '',
      pos: t.pos,
      posDetail: t.pos_detail_1,
      start: span.start + local,
      end: span.start + local + surface.length,
      isContent: content,
      isUnknown: unknown,
      isProper: isProperNoun(t),
      clickable: isClickable(t),
      isTarget: false,
    });
  }
  const is1T = unknownLemmas.size === 1;
  if (is1T) for (const tk of tokens) if (tk.isUnknown) tk.isTarget = true;
  return {
    text: span.text,
    start: span.start,
    end: span.end,
    tokens,
    unknownLemmas: [...unknownLemmas],
    unknownCount: unknownLemmas.size,
    is1T,
  };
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
  return analyzeSpan({ text, start: 0, end: text.length }, knownSet, opts.exclude || null);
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
    span.dataset.base = tok.base;
    span.dataset.surface = tok.surface;
    if (tok.reading) span.dataset.reading = tok.reading;
    span.dataset.pos = tok.pos;
    span.dataset.sentence = sentence.text;
  }
  if (markSentence && sentence.is1T) span.classList.add('sent-1t');
  return span;
}

/**
 * Render text into a DocumentFragment with sentence and token spans.
 * Unknown content words get .tok-unknown, sentences with exactly one unknown
 * word get .sent-1t and that word gets .tok-target.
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
    const sEl = document.createElement('span');
    sEl.className = s.is1T ? 'sentence sent-1t' : 'sentence';
    sEl.dataset.sentence = s.text;
    sEl.dataset.unknown = String(s.unknownCount);
    let inner = s.start;
    for (const tok of s.tokens) {
      if (tok.start > inner) sEl.appendChild(document.createTextNode(text.slice(inner, tok.start)));
      if (tok.clickable) sEl.appendChild(createTokenElement(tok, tok.surface, s));
      else sEl.appendChild(document.createTextNode(tok.surface));
      inner = tok.end;
    }
    if (s.end > inner) sEl.appendChild(document.createTextNode(text.slice(inner, s.end)));
    frag.appendChild(sEl);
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
