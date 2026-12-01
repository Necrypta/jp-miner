// js/epub-reader.js
// EPUB mode of the E-books view: unzips the book in the browser, shows one
// spine section (chapter) at a time as sanitized HTML with the book's ruby
// kept, tokenizes its text in place (clickable words, 1T/2T highlighting) and
// supports vertical (tategaki) books.

import { listZipEntries, readZipEntryText, readZipEntryBlob } from './zip.js';
import { isTokenizerReady, analyzeText, prepareTexts } from './tokenizer.js';
import { hidePopup } from './dictionary.js';
import { buildPieces, fillItemSpan } from './pdf-reader.js';

const POS_KEY = 'jpminer.epubPos';

// Elements dropped with their content.
const DROP = new Set(['script', 'style', 'link', 'meta', 'title', 'head', 'iframe', 'frame', 'object', 'embed', 'form',
  'input', 'button', 'select', 'textarea', 'audio', 'video', 'canvas', 'noscript', 'template', 'math']);
// Elements kept (as plain HTML elements, without the book's styles).
const KEEP = new Set(['p', 'div', 'span', 'section', 'article', 'header', 'footer', 'aside', 'nav', 'main',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'hr', 'ruby', 'rb', 'rt', 'rp', 'rtc', 'em', 'strong', 'b', 'i', 'u', 's',
  'sub', 'sup', 'small', 'big', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'table', 'thead', 'tbody', 'tfoot',
  'tr', 'td', 'th', 'caption', 'figure', 'figcaption', 'pre', 'code', 'a', 'cite', 'q', 'abbr', 'mark', 'del', 'ins']);
// Text inside one of these (nearest one) is analyzed as one unit.
const BLOCK = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'aside', 'nav', 'main',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'dt', 'dd', 'blockquote', 'td', 'th', 'caption', 'figure', 'figcaption',
  'pre', 'ul', 'ol', 'dl', 'table', 'tr']);
const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp' };

let app = null;
let host = null; // { container, onChange } from the E-books view
const state = {
  book: null,       // { file, key, title, entries, spine, toc, vertical }
  index: 0,
  token: 0,
  template: null,   // sanitized (un-annotated) fragment of the current section
  templateImages: [], // image paths of the template's <img> elements, in order
  chapterEl: null,
  imageUrls: new Map(),
  saveTimer: null,
};

/* ------------------------------------------------------------------------ */
/* Paths & XML                                                               */
/* ------------------------------------------------------------------------ */

function resolvePath(base, href) {
  try {
    const url = new URL(href, `http://epub.invalid/${base}`);
    if (url.host !== 'epub.invalid') return null;
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
}

function splitHref(base, href) {
  const hash = href.indexOf('#');
  const path = hash < 0 ? href : href.slice(0, hash);
  const frag = hash < 0 ? '' : decodeURIComponent(href.slice(hash + 1));
  return { path: path ? resolvePath(base, path) : base, frag };
}

function parseXml(text, type = 'application/xml') {
  const doc = new DOMParser().parseFromString(text, type);
  return doc.getElementsByTagName('parsererror').length ? null : doc;
}

/** Elements by local name, ignoring namespaces/prefixes. */
function byName(root, name) {
  return [...root.getElementsByTagName('*')].filter((n) => n.localName === name);
}

async function entryText(path) {
  const entry = state.book.entries.get(path);
  if (!entry) throw new Error(`Missing file in EPUB: ${path}`);
  return readZipEntryText(state.book.file, entry);
}

/* ------------------------------------------------------------------------ */
/* Loading                                                                   */
/* ------------------------------------------------------------------------ */

async function loadBook(file) {
  const list = await listZipEntries(file);
  const entries = new Map(list.map((e) => [e.name, e]));
  const book = { file, entries, key: `${file.name}|${file.size}`, title: file.name, spine: [], toc: new Map(), vertical: false };
  state.book = book;
  const container = parseXml(await entryText('META-INF/container.xml'));
  const rootfile = container && byName(container, 'rootfile')[0];
  const opfPath = rootfile && rootfile.getAttribute('full-path');
  if (!opfPath) throw new Error('Not an EPUB (META-INF/container.xml has no rootfile).');
  const opf = parseXml(await entryText(opfPath));
  if (!opf) throw new Error('The EPUB package file could not be read.');
  const title = byName(opf, 'title')[0];
  if (title && title.textContent.trim()) book.title = title.textContent.trim();
  const manifest = new Map();
  for (const item of byName(opf, 'item')) {
    manifest.set(item.getAttribute('id'), {
      path: resolvePath(opfPath, item.getAttribute('href') || ''),
      type: item.getAttribute('media-type') || '',
      props: item.getAttribute('properties') || '',
    });
  }
  const spineEl = byName(opf, 'spine')[0];
  for (const ref of spineEl ? byName(spineEl, 'itemref') : []) {
    const item = manifest.get(ref.getAttribute('idref'));
    if (!item || !item.path || !entries.has(item.path)) continue;
    if (!/html|xml/.test(item.type) && !/\.x?html?$/i.test(item.path)) continue;
    book.spine.push({ path: item.path, linear: ref.getAttribute('linear') !== 'no' });
  }
  if (!book.spine.length) throw new Error('This EPUB has no readable sections.');

  // Vertical books: right-to-left page progression or vertical-rl in the CSS.
  let vertical = spineEl && spineEl.getAttribute('page-progression-direction') === 'rtl';
  if (!vertical) {
    for (const item of manifest.values()) {
      if (item.type !== 'text/css' || !entries.has(item.path)) continue;
      try {
        if (/writing-mode\s*:\s*vertical-rl/i.test(await entryText(item.path))) { vertical = true; break; }
      } catch { /* ignore */ }
    }
  }
  book.vertical = !!vertical;

  // Table of contents (EPUB 3 nav document, else EPUB 2 NCX) for section names.
  try {
    const nav = [...manifest.values()].find((i) => /\bnav\b/.test(i.props));
    if (nav) book.navPath = nav.path;
    if (nav && entries.has(nav.path)) {
      const doc = parseXml(await entryText(nav.path), 'application/xhtml+xml') || new DOMParser().parseFromString(await entryText(nav.path), 'text/html');
      const tocNav = byName(doc, 'nav').find((n) => /toc/.test(n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '')) || byName(doc, 'nav')[0];
      for (const a of tocNav ? byName(tocNav, 'a') : []) addToc(book, nav.path, a.getAttribute('href'), a.textContent);
    }
    const ncxId = spineEl && spineEl.getAttribute('toc');
    const ncx = (ncxId && manifest.get(ncxId)) || [...manifest.values()].find((i) => i.type === 'application/x-dtbncx+xml');
    if (!book.toc.size && ncx && entries.has(ncx.path)) {
      const doc = parseXml(await entryText(ncx.path));
      for (const np of doc ? byName(doc, 'navPoint') : []) {
        const label = byName(np, 'text')[0];
        const content = byName(np, 'content')[0];
        if (label && content) addToc(book, ncx.path, content.getAttribute('src'), label.textContent);
      }
    }
  } catch (err) {
    console.warn('EPUB table of contents could not be read', err);
  }
  return book;
}

function addToc(book, base, href, label) {
  if (!href) return;
  const { path } = splitHref(base, href);
  const text = String(label || '').replace(/\s+/g, ' ').trim();
  if (path && text && !book.toc.has(path)) book.toc.set(path, text);
}

/** Display names for the spine sections (TOC title, or the nearest earlier one). */
export function sectionLabels() {
  if (!state.book) return [];
  let last = '';
  return state.book.spine.map((s, i) => {
    const t = state.book.toc.get(s.path);
    if (t) { last = t; return `${i + 1}. ${t}`; }
    if (s.path === state.book.navPath) return `${i + 1}. Contents`;
    return last ? `${i + 1}. ${last} (cont.)` : `${i + 1}`;
  });
}

/* ------------------------------------------------------------------------ */
/* Sanitizing                                                                */
/* ------------------------------------------------------------------------ */

function markerClasses(node) {
  const cls = `${node.getAttribute('class') || ''} ${node.getAttribute('style') || ''}`;
  const out = [];
  if (/tcy|tate-?chu|tatechu|text-combine/i.test(cls)) out.push('epub-tcy');
  if (/sesame|boten|em-dot|emphasis/i.test(cls)) out.push('epub-boten');
  if (/(^|[\s-])upright/i.test(cls)) out.push('epub-upright');
  return out;
}

function imageFor(path, alt, images) {
  const img = document.createElement('img');
  img.alt = alt || '';
  img.className = 'epub-img';
  img.decoding = 'async';
  images.push({ img, path });
  return img;
}

/** Copy a parsed XHTML body into the page: whitelisted tags, no styles or scripts. */
function sanitize(node, base, images) {
  const frag = document.createDocumentFragment();
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
      frag.appendChild(document.createTextNode(child.data));
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = child.localName.toLowerCase();
    if (DROP.has(tag)) continue;
    if (tag === 'svg') {
      // Cover pages: <svg><image xlink:href="cover.jpg"/></svg>
      for (const im of byName(child, 'image')) {
        const href = im.getAttribute('href') || im.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (href) frag.appendChild(imageFor(resolvePath(base, href), '', images));
      }
      continue;
    }
    if (tag === 'img' || tag === 'image') {
      const src = child.getAttribute('src') || child.getAttribute('href') || child.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (src && !/^data:/i.test(src)) frag.appendChild(imageFor(resolvePath(base, src), child.getAttribute('alt'), images));
      continue;
    }
    if (!KEEP.has(tag)) {
      frag.appendChild(sanitize(child, base, images)); // unwrap unknown tags (font, custom…)
      continue;
    }
    const el = document.createElement(tag);
    const id = child.getAttribute('id');
    if (id) el.dataset.epubId = id;
    for (const c of markerClasses(child)) el.classList.add(c);
    for (const attr of ['colspan', 'rowspan']) if (child.hasAttribute(attr)) el.setAttribute(attr, child.getAttribute(attr));
    if (tag === 'a') {
      const href = child.getAttribute('href') || child.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
      if (/^https?:\/\//i.test(href)) {
        el.href = href;
        el.target = '_blank';
        el.rel = 'noopener noreferrer';
      } else if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href)) {
        el.dataset.epubHref = href;
        el.href = '#';
      }
    }
    el.appendChild(sanitize(child, base, images));
    frag.appendChild(el);
  }
  return frag;
}

async function loadImages(images, token) {
  await Promise.all(images.map(async ({ img, path }) => {
    try {
      let url = state.imageUrls.get(path);
      if (!url) {
        const entry = state.book.entries.get(path);
        if (!entry) return;
        const ext = (path.split('.').pop() || '').toLowerCase();
        url = URL.createObjectURL(await readZipEntryBlob(state.book.file, entry, IMAGE_TYPES[ext] || ''));
        state.imageUrls.set(path, url);
      }
      if (token === state.token) img.src = url;
    } catch (err) {
      console.warn('EPUB image failed', path, err);
    }
  }));
}

/* ------------------------------------------------------------------------ */
/* Annotation                                                                */
/* ------------------------------------------------------------------------ */

function blockOf(node, root) {
  for (let n = node; n && n !== root; n = n.parentElement) if (BLOCK.has(n.localName)) return n;
  return root;
}

/** Text units of a section: per block, its text nodes (furigana skipped) and joined text. */
function collectBlocks(root) {
  const blocks = new Map();
  const get = (b) => {
    let e = blocks.get(b);
    if (!e) { e = { text: '', parts: [] }; blocks.set(b, e); }
    return e;
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeType === Node.ELEMENT_NODE && (n.localName === 'rt' || n.localName === 'rp')
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.ELEMENT_NODE) {
      if (n.localName === 'br') get(blockOf(n.parentElement, root)).text += '\n';
      continue;
    }
    const b = get(blockOf(n.parentElement, root));
    const start = b.text.length;
    // Source line breaks are layout whitespace; only <br> breaks a line.
    b.text += n.data.replace(/[\r\n]/g, ' ');
    b.parts.push({ node: n, start, end: b.text.length });
  }
  return [...blocks.values()].filter((b) => /[^\s　]/.test(b.text));
}

async function annotate(root, token) {
  if (!isTokenizerReady()) return;
  const blocks = collectBlocks(root);
  try {
    await prepareTexts(blocks.map((b) => b.text), { breakOnNewline: true });
  } catch (err) {
    console.warn('Tokenizing EPUB section failed', err);
    return;
  }
  if (token !== state.token) return;
  for (const b of blocks) {
    let pieces;
    try {
      pieces = buildPieces(analyzeText(b.text, app.knownWords, { breakOnNewline: true }));
    } catch {
      continue;
    }
    const idx = { i: 0 };
    for (const part of b.parts) {
      if (!part.node.parentNode) continue;
      const frag = document.createDocumentFragment();
      fillItemSpan(frag, part.node.data, part, pieces, idx, b.text);
      part.node.replaceWith(frag);
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Rendering & navigation                                                    */
/* ------------------------------------------------------------------------ */

export function isEpubOpen() { return !!state.book; }

function isVertical() {
  const mode = app.settings.epubWriting || 'auto';
  return mode === 'vertical' || (mode === 'auto' && !!state.book?.vertical);
}

function applyLayout() {
  const el = state.chapterEl;
  if (!el) return;
  el.classList.toggle('epub-vertical', isVertical());
  el.style.setProperty('--epub-zoom', String(Number(app.settings.epubZoom) || 1));
}

async function readSection(i) {
  const sec = state.book.spine[i];
  const text = await entryText(sec.path);
  const doc = parseXml(text, 'application/xhtml+xml') || new DOMParser().parseFromString(text, 'text/html');
  const body = doc.body || byName(doc, 'body')[0] || doc.documentElement;
  const images = [];
  const frag = sanitize(body, sec.path, images);
  return { frag, images };
}

/** Scroll position within the section as a 0–1 fraction. */
function readProgress() {
  const el = state.chapterEl;
  if (!el) return 0;
  if (el.classList.contains('epub-vertical')) {
    const max = el.scrollWidth - el.clientWidth;
    return max > 0 ? Math.min(1, Math.abs(el.scrollLeft) / max) : 0;
  }
  const r = el.getBoundingClientRect();
  const span = el.offsetHeight - window.innerHeight * 0.5;
  return span > 0 ? Math.max(0, Math.min(1, -r.top / span)) : 0;
}

function setProgress(f) {
  const el = state.chapterEl;
  if (!el) return;
  if (el.classList.contains('epub-vertical')) {
    el.scrollLeft = -(el.scrollWidth - el.clientWidth) * f;
    const top = window.scrollY + host.container.getBoundingClientRect().top - topOffset();
    window.scrollTo({ top: Math.max(0, top) });
  } else {
    const span = el.offsetHeight - window.innerHeight * 0.5;
    window.scrollTo({ top: Math.max(0, window.scrollY + el.getBoundingClientRect().top - topOffset() + span * f) });
  }
}

function topOffset() {
  const tb = document.querySelector('#view-pdf .toolbar');
  return (tb?.getBoundingClientRect().bottom || 0) + 8;
}

function savePosition() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    if (!state.book) return;
    try {
      const all = JSON.parse(localStorage.getItem(POS_KEY) || '{}');
      all[state.book.key] = { i: state.index, f: Math.round(readProgress() * 1000) / 1000, t: Date.now() };
      // Keep the 50 most recent books.
      const keys = Object.keys(all).sort((a, b) => (all[b].t || 0) - (all[a].t || 0));
      for (const k of keys.slice(50)) delete all[k];
      localStorage.setItem(POS_KEY, JSON.stringify(all));
    } catch { /* storage full or blocked */ }
  }, 400);
}

function savedPosition(key) {
  try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}')[key] || null; } catch { return null; }
}

/**
 * Render the current section from its template and annotate it. A first
 * render shows the text at once and annotates it in place; a re-render
 * (known words changed) annotates a detached copy and swaps it in, keeping
 * the exact scroll position.
 */
async function renderCurrent({ progress = 0, frag = '' } = {}) {
  const token = ++state.token;
  const el = document.createElement('div');
  el.className = 'epub-chapter reader';
  el.lang = 'ja';
  el.appendChild(state.template.cloneNode(true));
  const imgs = [...el.querySelectorAll('img.epub-img')];
  loadImages(imgs.map((img, n) => ({ img, path: state.templateImages[n] })).filter((x) => x.path), token);
  wireChapter(el);
  const old = state.chapterEl && state.chapterEl.isConnected ? state.chapterEl : null;
  if (old) {
    await annotate(el, token);
    if (token !== state.token) return;
    const left = old.scrollLeft;
    const y = window.scrollY;
    if (old.contains(document.activeElement)) document.activeElement.blur();
    state.chapterEl = el;
    applyLayout();
    old.replaceWith(el);
    el.scrollLeft = left;
    window.scrollTo({ top: y });
    return;
  }
  state.chapterEl = el;
  applyLayout();
  host.container.textContent = '';
  host.container.appendChild(el);
  host.container.appendChild(navRow());
  if (frag) scrollToFragment(frag);
  else setProgress(progress);
  await annotate(el, token);
}

async function openSection(i, opts = {}) {
  if (!state.book) return;
  const n = state.book.spine.length;
  i = Math.max(0, Math.min(n - 1, i));
  const token = ++state.token;
  const { frag, images } = await readSection(i);
  if (token !== state.token) return;
  state.index = i;
  state.template = frag;
  state.templateImages = images.map((x) => x.path);
  // The template's <img> elements are the ones in `images`; cloning keeps their order.
  hidePopup();
  state.chapterEl = null;
  await renderCurrent(opts);
  host.onChange();
  savePosition();
}

function scrollToFragment(id) {
  const target = state.chapterEl && [...state.chapterEl.querySelectorAll('[data-epub-id]')].find((n) => n.dataset.epubId === id);
  if (!target) { setProgress(0); return; }
  if (state.chapterEl.classList.contains('epub-vertical')) {
    setProgress(0);
    target.scrollIntoView({ block: 'nearest', inline: 'start' });
  } else {
    window.scrollTo({ top: Math.max(0, window.scrollY + target.getBoundingClientRect().top - topOffset()) });
  }
}

function navRow() {
  const row = document.createElement('div');
  row.className = 'epub-nav';
  const mk = (text, delta) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn';
    b.textContent = text;
    b.addEventListener('click', () => goSection(state.index + delta));
    return b;
  };
  const prev = mk('‹ Previous section', -1);
  const next = mk('Next section ›', 1);
  prev.disabled = state.index <= 0;
  next.disabled = state.index >= state.book.spine.length - 1;
  row.append(prev, next);
  return row;
}

function wireChapter(el) {
  // Internal links (table of contents, notes) open their section.
  el.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a || !el.contains(a)) return;
    if (a.dataset.epubHref === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    const { path, frag } = splitHref(state.book.spine[state.index].path, a.dataset.epubHref);
    const idx = state.book.spine.findIndex((s) => s.path === path);
    if (idx === state.index) scrollToFragment(frag);
    else if (idx >= 0) openSection(idx, { frag });
  }, true);
  // Vertical text scrolls sideways: let the mouse wheel do that.
  el.addEventListener('wheel', (e) => {
    if (!el.classList.contains('epub-vertical') || e.ctrlKey) return;
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    const max = el.scrollWidth - el.clientWidth;
    const pos = Math.abs(el.scrollLeft);
    if ((e.deltaY > 0 && pos >= max - 1) || (e.deltaY < 0 && pos <= 0)) return; // let the page scroll
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 30 : e.deltaMode === 2 ? el.clientWidth : 1;
    el.scrollLeft -= e.deltaY * unit;
  }, { passive: false });
  el.addEventListener('scroll', savePosition, { passive: true });
}

/* ------------------------------------------------------------------------ */
/* API for the E-books view                                                  */
/* ------------------------------------------------------------------------ */

export async function openEpub(file) {
  closeEpub();
  host.container.textContent = '';
  host.container.appendChild(Object.assign(document.createElement('div'), { className: 'empty-state', textContent: `Loading ${file.name}…` }));
  try {
    await loadBook(file);
  } catch (err) {
    state.book = null;
    throw err;
  }
  const pos = savedPosition(state.book.key);
  let start = pos ? pos.i : state.book.spine.findIndex((s) => s.linear);
  if (start < 0) start = 0;
  await openSection(start, { progress: pos ? pos.f : 0 });
  app.toast(`Opened ${state.book.title} (${state.book.spine.length} sections${state.book.vertical ? ', vertical' : ''}).`);
}

export function closeEpub() {
  state.token += 1;
  for (const url of state.imageUrls.values()) URL.revokeObjectURL(url);
  state.imageUrls.clear();
  state.book = null;
  state.template = null;
  state.chapterEl = null;
}

export function goSection(i) {
  if (!state.book || i < 0 || i >= state.book.spine.length || i === state.index) return;
  openSection(i, { progress: 0 });
}

export function epubInfo() {
  if (!state.book) return null;
  return { index: state.index, count: state.book.spine.length, title: state.book.title, vertical: isVertical(), labels: sectionLabels() };
}

/** Re-render after a layout setting changed (zoom, writing mode), keeping the position. */
export function relayoutEpub() {
  if (!state.chapterEl) return;
  const f = readProgress();
  applyLayout();
  requestAnimationFrame(() => setProgress(f));
  savePosition();
}

/** Re-annotate the current section (known words changed / tokenizer ready). */
export function reannotateEpub() {
  if (state.template) renderCurrent();
}

export function initEpubReader(appCtx, hostCtx) {
  app = appCtx;
  host = hostCtx;
  window.addEventListener('scroll', () => { if (state.chapterEl && app.settings.mode === 'pdf') savePosition(); }, { passive: true });
}
