// js/pdf-text.js
// Clean-up of PDF.js text content for Japanese books:
//  - /ActualText: many PDFs (e.g. from iLovePDF, Word, some ebook converters)
//    draw kana with fonts whose ToUnicode maps every glyph to U+0000 and put
//    the real text in `/Span <</ActualText (...)>> BDC … EMC` marked content.
//    PDF.js 3.x ignores ActualText, so we read it from the page's content
//    stream ourselves and substitute it for the glyphs it covers.
//  - Compatibility characters (vertical presentation forms ︑︙﹁, Kangxi
//    radicals ⾒, half-width kana) are normalised to ordinary text.
//  - Furigana (small text beside/above a line) and stray spaces that PDF.js
//    inserts around it are dropped, so readings don't end up in sentences.

/* ------------------------------------------------------------------------ */
/* Minimal PDF object reader (enough to find a page's content streams)      */
/* ------------------------------------------------------------------------ */

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set('()<>[]{}/%'.split('').map((c) => c.charCodeAt(0)));

class Lexer {
  /** @param {string} s latin1 string (one char per byte) */
  constructor(s, pos = 0) {
    this.s = s;
    this.pos = pos;
  }

  skipWs() {
    const s = this.s;
    for (;;) {
      const c = s.charCodeAt(this.pos);
      if (WS.has(c)) { this.pos++; continue; }
      if (c === 0x25) { // % comment
        while (this.pos < s.length && s[this.pos] !== '\n' && s[this.pos] !== '\r') this.pos++;
        continue;
      }
      return;
    }
  }

  /** Next token: {t:'num'|'name'|'str'|'op'|'punct', v} or null at end. */
  next() {
    this.skipWs();
    const s = this.s;
    if (this.pos >= s.length) return null;
    const c = s[this.pos];
    if (c === '(') return { t: 'str', v: this.readLiteral() };
    if (c === '<') {
      if (s[this.pos + 1] === '<') { this.pos += 2; return { t: 'punct', v: '<<' }; }
      return { t: 'str', v: this.readHex() };
    }
    if (c === '>' && s[this.pos + 1] === '>') { this.pos += 2; return { t: 'punct', v: '>>' }; }
    if (c === '[' || c === ']' || c === '{' || c === '}') { this.pos++; return { t: 'punct', v: c }; }
    if (c === '/') {
      this.pos++;
      const start = this.pos;
      while (this.pos < s.length && !WS.has(s.charCodeAt(this.pos)) && !DELIM.has(s.charCodeAt(this.pos))) this.pos++;
      return { t: 'name', v: s.slice(start, this.pos).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) };
    }
    const start = this.pos;
    while (this.pos < s.length && !WS.has(s.charCodeAt(this.pos)) && !DELIM.has(s.charCodeAt(this.pos))) this.pos++;
    if (this.pos === start) { this.pos++; return { t: 'op', v: c }; }
    const word = s.slice(start, this.pos);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return { t: 'num', v: Number(word) };
    return { t: 'op', v: word };
  }

  readLiteral() {
    const s = this.s;
    let depth = 0;
    let out = '';
    this.pos++; // (
    while (this.pos < s.length) {
      const c = s[this.pos++];
      if (c === '\\') {
        const e = s[this.pos++];
        const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
        if (e in map) out += map[e];
        else if (e >= '0' && e <= '7') {
          let oct = e;
          while (oct.length < 3 && s[this.pos] >= '0' && s[this.pos] <= '7') oct += s[this.pos++];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else if (e === '\r') { if (s[this.pos] === '\n') this.pos++; }
        else if (e !== '\n') out += e;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') {
        if (depth === 0) break;
        depth--;
      }
      out += c;
    }
    return out;
  }

  readHex() {
    const s = this.s;
    const end = s.indexOf('>', this.pos);
    const hex = s.slice(this.pos + 1, end < 0 ? s.length : end).replace(/[^0-9a-fA-F]/g, '');
    this.pos = end < 0 ? s.length : end + 1;
    let out = '';
    for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt((hex.slice(i, i + 2) + '0').slice(0, 2), 16));
    return out;
  }
}

/** Parse one PDF value (dict, array, ref, …) starting at the lexer position. */
function parseValue(lx, first = lx.next()) {
  if (!first) return null;
  if (first.t === 'punct' && first.v === '<<') {
    const dict = new Map();
    for (;;) {
      const k = lx.next();
      if (!k || (k.t === 'punct' && k.v === '>>')) break;
      if (k.t !== 'name') continue;
      dict.set(k.v, parseValue(lx));
    }
    return dict;
  }
  if (first.t === 'punct' && first.v === '[') {
    const arr = [];
    for (;;) {
      const save = lx.pos;
      const tok = lx.next();
      if (!tok || (tok.t === 'punct' && tok.v === ']')) break;
      lx.pos = save;
      arr.push(parseValue(lx));
    }
    return arr;
  }
  if (first.t === 'num' && Number.isInteger(first.v)) {
    // Possible indirect reference "n g R".
    const save = lx.pos;
    const a = lx.next();
    const b = lx.next();
    if (a && a.t === 'num' && b && b.t === 'op' && b.v === 'R') return { ref: first.v, gen: a.v };
    lx.pos = save;
    return first.v;
  }
  if (first.t === 'name') return { name: first.v };
  if (first.t === 'str') return { str: first.v };
  if (first.t === 'num') return first.v;
  if (first.t === 'op') {
    if (first.v === 'true') return true;
    if (first.v === 'false') return false;
    return null;
  }
  return null;
}

async function inflate(bytes) {
  for (const format of ['deflate', 'deflate-raw']) {
    try {
      const input = format === 'deflate' ? bytes : bytes.subarray(2);
      const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream(format));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      // try the next format
    }
  }
  throw new Error('inflate failed');
}

const latin1 = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return out;
};

class PdfFile {
  constructor(bytes) {
    this.bytes = bytes;
    this.str = latin1(bytes);
    this.offsets = new Map(); // obj num -> byte offset of "n g obj"
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    while ((m = re.exec(this.str))) this.offsets.set(Number(m[1]), m.index + m[0].length);
    this.objStmIndex = null; // obj num -> {stream, index}
    this.cache = new Map();
  }

  async resolve(v) {
    let guard = 0;
    while (v && typeof v === 'object' && 'ref' in v && guard++ < 20) v = await this.getObject(v.ref);
    return v;
  }

  async getObject(num) {
    if (this.cache.has(num)) return this.cache.get(num);
    let value = null;
    if (this.offsets.has(num)) {
      const lx = new Lexer(this.str, this.offsets.get(num));
      value = parseValue(lx);
      if (value instanceof Map) {
        const save = lx.pos;
        const tok = lx.next();
        if (tok && tok.t === 'op' && tok.v === 'stream') value = { dict: value, streamPos: lx.pos };
        else lx.pos = save;
      }
    } else {
      value = await this.fromObjectStream(num);
    }
    this.cache.set(num, value);
    return value;
  }

  async fromObjectStream(num) {
    if (!this.objStmIndex) {
      this.objStmIndex = new Map();
      for (const n of this.offsets.keys()) {
        const obj = await this.getObject(n);
        if (!obj || !obj.dict || obj.dict.get('Type')?.name !== 'ObjStm') continue;
        const data = latin1(await this.streamData(obj));
        const count = await this.resolve(obj.dict.get('N'));
        const first = await this.resolve(obj.dict.get('First'));
        const head = new Lexer(data, 0);
        for (let i = 0; i < count; i++) {
          const a = head.next();
          const b = head.next();
          if (!a || !b) break;
          if (!this.offsets.has(a.v)) this.objStmIndex.set(a.v, { data, pos: first + b.v });
        }
      }
    }
    const hit = this.objStmIndex.get(num);
    return hit ? parseValue(new Lexer(hit.data, hit.pos)) : null;
  }

  async streamData(obj) {
    const s = this.str;
    let start = obj.streamPos;
    if (s[start] === '\r') start++;
    if (s[start] === '\n') start++;
    let length = await this.resolve(obj.dict.get('Length'));
    if (!Number.isInteger(length) || s.slice(start + length, start + length + 20).indexOf('endstream') < 0) {
      const end = s.indexOf('endstream', start);
      length = (end < 0 ? s.length : end) - start;
    }
    let data = this.bytes.subarray(start, start + length);
    let filters = await this.resolve(obj.dict.get('Filter'));
    if (!filters) return data;
    if (!Array.isArray(filters)) filters = [filters];
    for (const f of filters) {
      const name = (await this.resolve(f))?.name;
      if (name === 'FlateDecode' || name === 'Fl') data = await inflate(data);
      else throw new Error(`Unsupported filter ${name}`);
    }
    return data;
  }
}

const fileCache = new WeakMap();
async function pdfFileFor(doc) {
  let entry = fileCache.get(doc);
  if (!entry) {
    entry = doc.getData().then((bytes) => new PdfFile(bytes));
    fileCache.set(doc, entry);
  }
  return entry;
}

function decodeTextString(raw) {
  if (raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < raw.length; i += 2) out += String.fromCharCode((raw.charCodeAt(i) << 8) | raw.charCodeAt(i + 1));
    return out;
  }
  if (raw.charCodeAt(0) === 0xef && raw.charCodeAt(1) === 0xbb && raw.charCodeAt(2) === 0xbf) {
    return new TextDecoder('utf-8').decode(Uint8Array.from(raw.slice(3), (c) => c.charCodeAt(0)));
  }
  return raw; // PDFDocEncoding ≈ Latin-1 for the characters that matter here
}

/** ActualText (or null) of every BDC operator in the page's content, in order. */
async function markedContentActualTexts(file, pageRef) {
  const page = await file.getObject(pageRef.num);
  if (!(page instanceof Map)) throw new Error('page object not found');
  let contents = await file.resolve(page.get('Contents'));
  if (!contents) return [];
  if (!Array.isArray(contents)) contents = [page.get('Contents')];
  let text = '';
  for (const c of contents) {
    const obj = c && 'ref' in c ? await file.getObject(c.ref) : c;
    if (!obj || !obj.dict) continue;
    text += `${latin1(await file.streamData(obj))}\n`;
  }
  // Named property lists (BDC /Span /MC0) live in /Resources /Properties.
  let props = null;
  const resources = await file.resolve(page.get('Resources'));
  if (resources instanceof Map) props = await file.resolve(resources.get('Properties'));

  const out = [];
  const lx = new Lexer(text);
  const operands = [];
  for (;;) {
    const save = lx.pos;
    const tok = lx.next();
    if (!tok) break;
    if (tok.t === 'op') {
      if (tok.v === 'BDC') {
        let dict = operands[operands.length - 1];
        if (dict && dict.name && props instanceof Map) dict = await file.resolve(props.get(dict.name));
        const at = dict instanceof Map ? await file.resolve(dict.get('ActualText')) : null;
        out.push(at && typeof at.str === 'string' ? decodeTextString(at.str) : null);
      } else if (tok.v === 'ID') {
        // Inline image data: skip to "EI".
        const m = /\sEI(?=[\s]|$)/.exec(text.slice(lx.pos));
        lx.pos += m ? m.index + m[0].length : text.length;
      }
      operands.length = 0;
      continue;
    }
    lx.pos = save;
    operands.push(parseValue(lx));
  }
  return out;
}

/* ------------------------------------------------------------------------ */
/* Text content clean-up                                                     */
/* ------------------------------------------------------------------------ */

const BAD_RE = /[\u0000�]/;

/**
 * Replace glyphs covered by /ActualText with that text. `items` must come from
 * getTextContent({ includeMarkedContent: true }); marker items are removed.
 */
export async function applyActualText(doc, pdfPage, textContent) {
  const items = textContent.items;
  const strip = () => { textContent.items = items.filter((it) => !it.type); };
  const needs = items.some((it) => typeof it.str === 'string' && BAD_RE.test(it.str));
  if (!needs || !pdfPage.ref) { strip(); return false; }
  let texts;
  try {
    texts = await markedContentActualTexts(await pdfFileFor(doc), pdfPage.ref);
  } catch (err) {
    console.warn('Reading ActualText failed', err);
    strip();
    return false;
  }
  const bdcCount = items.filter((it) => it.type === 'beginMarkedContentProps').length;
  if (bdcCount !== texts.length) {
    console.warn(`ActualText: ${texts.length} spans in content vs ${bdcCount} in text content; skipped`);
    strip();
    return false;
  }
  // Walk the items, tracking which ActualText span (outermost) each glyph is in.
  const stack = [];
  let k = 0;
  const owners = new Map(); // span index -> text items inside it
  for (const it of items) {
    if (it.type === 'beginMarkedContentProps') { stack.push(texts[k] !== null ? k : -1); k++; continue; }
    if (it.type === 'beginMarkedContent') { stack.push(-1); continue; }
    if (it.type === 'endMarkedContent') { stack.pop(); continue; }
    if (it.type) continue;
    const owner = stack.find((s) => s >= 0);
    if (owner === undefined) continue;
    if (!owners.has(owner)) owners.set(owner, []);
    owners.get(owner).push(it);
  }
  for (const [span, list] of owners) {
    // PDF.js may insert synthetic spaces (e.g. when jumping to furigana); the
    // text belongs on the first real glyph.
    const target = list.find((it) => it.str.trim() !== '') || list.find((it) => it.str !== '');
    if (!target) continue;
    for (const it of list) if (it.str !== '' || it === target) it.str = it === target ? texts[span] : '';
  }
  strip();
  return true;
}

const COMPAT_RE = /[⺀-⿟豈-﫿︐-︟︰-﹏｡-ﾟ]+/g;

/** Normalise presentation forms / radicals / half-width kana to ordinary text. */
export function normalizeCompat(str) {
  return str.replace(COMPAT_RE, (run) => {
    const n = run.normalize('NFKC');
    if (n === '...') return '…';
    if (n === '..') return '‥';
    // Vertical brackets etc. normalise to ASCII; use the full-width forms.
    return n.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  });
}

const CJK_RE = /[　-ヿ㐀-鿿豈-﫿！-｠々〆ヵヶ]/;

/** Item box in PDF user space: [x0, y0, x1, y1]. */
function itemBox(it, vertical) {
  const [a, b, c, d, x, y] = it.transform;
  const size = Math.hypot(c, d) || Math.hypot(a, b);
  if (vertical) return [x - size / 2, y - (it.height || size), x + size / 2, y];
  return [x, y - 0.2 * size, x + (it.width || size), y + 0.9 * size];
}

/**
 * Normalise characters and drop furigana and stray spaces in place.
 * Dropped items keep their place (str = '') so EOL markers survive.
 */
export function cleanTextItems(textContent) {
  const { items, styles } = textContent;
  const geo = [];
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    it.str = normalizeCompat(it.str.replace(/\u0000/g, ''));
    if (!it.str.trim()) continue;
    const size = Math.hypot(it.transform[2], it.transform[3]) || Math.hypot(it.transform[0], it.transform[1]);
    geo.push({ it, size, box: itemBox(it, !!styles[it.fontName]?.vertical) });
  }
  // Furigana: kana-only text at most ~70% the size of a glyph it sits right
  // beside (vertical text) or just above (horizontal text).
  const big = geo.filter((g) => CJK_RE.test(g.it.str));
  for (const r of geo) {
    if (!/^[ぁ-ヿー・]+$/.test(r.it.str.trim())) continue;
    const [rx0, ry0, rx1, ry1] = r.box;
    const isRuby = big.some((L) => {
      if (L === r || L.size < r.size * 1.4) return false;
      const [lx0, ly0, lx1, ly1] = L.box;
      const gap = 0.7 * L.size;
      const yOverlap = Math.min(ry1, ly1) - Math.max(ry0, ly0) > -0.5 * L.size;
      const xOverlap = Math.min(rx1, lx1) - Math.max(rx0, lx0) > -0.5 * L.size;
      const beside = yOverlap && ((rx0 >= lx1 - 0.2 * L.size && rx0 - lx1 < gap) || (rx1 <= lx0 + 0.2 * L.size && lx0 - rx1 < gap));
      const above = xOverlap && ry0 >= ly1 - 0.2 * L.size && ry0 - ly1 < gap;
      return beside || above;
    });
    if (isRuby) r.it.str = '';
  }
  // Whitespace-only items next to Japanese text are layout artefacts.
  const textItems = items.filter((it) => typeof it.str === 'string');
  textItems.forEach((it, i) => {
    if (!it.str || it.str.trim()) return;
    let prev = '';
    let next = '';
    for (let j = i - 1; j >= 0 && !prev; j--) prev = textItems[j].str.trim();
    for (let j = i + 1; j < textItems.length && !next; j++) next = textItems[j].str.trim();
    if (CJK_RE.test(prev.slice(-1)) || CJK_RE.test(next.charAt(0))) it.str = '';
  });
}
