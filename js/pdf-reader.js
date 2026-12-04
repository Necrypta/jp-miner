// js/pdf-reader.js
// E-books view. PDFs: PDF.js rendering with a tokenized, clickable text layer,
// 1T/2T highlighting and full-sentence extraction across text items. EPUBs are
// handled by epub-reader.js; this module owns the shared toolbar.

import { onShortcut } from './keys.js';
import { loadTokenizer, isTokenizerReady, analyzeText, createTokenElement, renderAnnotated, prepareTexts, clauseAt } from './tokenizer.js';
import { attachLookup, hidePopup, isPopupOpen } from './dictionary.js';
import { applyActualText, cleanTextItems } from './pdf-text.js';
import { initEpubReader, openEpub, closeEpub, isEpubOpen, goSection, epubInfo, relayoutEpub, reannotateEpub, nextPage, prevPage } from './epub-reader.js';

const PDFJS_VERSION = '3.11.174';
const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
const ENDERS_RE = /[。！？!?」』）)】]$/;
// The text layer is invisible; only its character advances matter. Japanese
// fonts give every kana/kanji a 1em advance (also vertically), whereas a
// generic fallback can mix fonts with uneven or missing vertical metrics.
const JP_LAYER_FONTS = '"Yu Gothic", YuGothic, Meiryo, "MS Gothic", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans CJK JP", "Noto Sans JP", "Source Han Sans JP", IPAGothic, "IPAexGothic", "Droid Sans Fallback"';

let app = null;
const ui = {};
const state = {
  doc: null,
  pages: [],          // {num, el, width, height, rendered, rendering, textContent, pageText, ranges}
  baseScale: 1,
  zoom: 1,
  observer: null,
  loadToken: 0,
  current: 1,
  lastWidth: 0,
};

function getPdfjs() {
  const lib = window.pdfjsLib;
  if (!lib) throw new Error('PDF.js did not load from the CDN.');
  if (!lib.GlobalWorkerOptions.workerSrc) lib.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}/build/pdf.worker.min.js`;
  return lib;
}

/* ------------------------------------------------------------------------ */
/* Text extraction                                                           */
/* ------------------------------------------------------------------------ */

/**
 * Concatenate PDF text items into one page string and record each item's
 * character range. Japanese lines are joined without spaces; a newline is kept
 * only after sentence-ending punctuation (paragraph-ish breaks).
 */
export function buildPageText(items) {
  let text = '';
  const ranges = [];
  for (const item of items) {
    const str = typeof item.str === 'string' ? item.str : '';
    const start = text.length;
    text += str;
    ranges.push(str ? { start, end: text.length } : null);
    if (item.hasEOL) {
      const last = text.slice(-1);
      if (ENDERS_RE.test(last)) text += '\n';
      else if (/[A-Za-z0-9,.;:]$/.test(last)) text += ' ';
    }
  }
  return { text, ranges };
}

/** Split analyzed sentences into ordered pieces (token / gap) over page offsets. */
export function buildPieces(sentences) {
  const pieces = [];
  for (const s of sentences) {
    let cursor = s.start;
    for (const tok of s.tokens) {
      if (tok.start > cursor) pieces.push({ start: cursor, end: tok.start, tok: null, sent: s });
      pieces.push({ start: tok.start, end: tok.end, tok, sent: s });
      cursor = tok.end;
    }
    if (s.end > cursor) pieces.push({ start: cursor, end: s.end, tok: null, sent: s });
  }
  return pieces;
}

/* ------------------------------------------------------------------------ */
/* Rendering                                                                 */
/* ------------------------------------------------------------------------ */

export function fillItemSpan(span, str, range, pieces, pieceIdxRef, pageText) {
  if (!pieces || !range) { span.textContent = str; return; }
  let pos = range.start;
  let i = pieceIdxRef.i;
  while (i < pieces.length && pieces[i].end <= range.start) i++;
  pieceIdxRef.i = i;
  while (pos < range.end) {
    const p = pieces[i];
    if (!p || p.start >= range.end) {
      span.appendChild(document.createTextNode(pageText.slice(pos, range.end)));
      break;
    }
    if (p.start > pos) {
      span.appendChild(document.createTextNode(pageText.slice(pos, Math.min(p.start, range.end))));
      pos = Math.min(p.start, range.end);
      continue;
    }
    const sliceEnd = Math.min(p.end, range.end);
    const slice = pageText.slice(pos, sliceEnd);
    if (p.tok) {
      span.appendChild(createTokenElement(p.tok, slice, p.sent, true));
    } else if (clauseAt(p.sent, p.start).is1T || clauseAt(p.sent, p.start).is2T) {
      const g = document.createElement('span');
      g.className = clauseAt(p.sent, p.start).is1T ? 'sent-1t' : 'sent-2t';
      g.textContent = slice;
      span.appendChild(g);
    } else {
      span.appendChild(document.createTextNode(slice));
    }
    pos = sliceEnd;
    if (p.end <= range.end) i++;
  }
}

/**
 * Group the page's text items into layer units. Runs of upright, horizontal-
 * font glyphs placed one under another (vertical text drawn glyph by glyph,
 * common in converted or OCR'd books) become one vertical column unit, like
 * text in a vertical font; everything else stays one unit per item.
 */
function groupItems(geo, ranges, scale) {
  const short = (g) => !g.vfont && Math.abs(g.angle) < 1e-3 && [...g.item.str.trim()].length <= 2;
  const follows = (a, b) => {
    if (!short(a) || !short(b) || ranges[a.idx].end !== ranges[b.idx].start) return false;
    const fs = Math.max(a.fontHeight, b.fontHeight);
    if (Math.min(a.fontHeight, b.fontHeight) < 0.8 * fs) return false; // e.g. furigana next to the column
    const dx = Math.abs(a.tx[4] - b.tx[4]);
    const dy = b.tx[5] - a.tx[5];
    return dx < 0.35 * fs && dy > 0.5 * fs && dy < 2.5 * fs;
  };
  const units = [];
  for (let i = 0; i < geo.length; i++) {
    let j = i;
    while (j + 1 < geo.length && follows(geo[j], geo[j + 1])) j++;
    const first = geo[i];
    if (j === i) {
      units.push({
        kind: first.vfont ? 'vfont' : 'h',
        g: first,
        range: ranges[first.idx],
        targetLength: (first.vfont ? first.item.height : first.item.width) * scale,
      });
      continue;
    }
    const last = geo[j];
    units.push({
      kind: 'stack',
      g: first,
      range: { start: ranges[first.idx].start, end: ranges[last.idx].end },
      targetLength: last.tx[5] - first.tx[5] + Math.max(last.item.width * scale, last.fontHeight * 0.5),
    });
    i = j;
  }
  return units;
}

function buildTextLayer(page, viewport, layer) {
  const pdfjs = getPdfjs();
  const { textContent, pageText, ranges } = page;
  let pieces = null;
  if (isTokenizerReady()) {
    try {
      pieces = buildPieces(analyzeText(pageText, app.knownWords, { breakOnNewline: true }));
    } catch (err) {
      console.warn('Tokenizing page failed', err);
    }
  }
  const geo = textContent.items.map((item, idx) => {
    if (!ranges[idx] || !item.str) return null;
    const style = textContent.styles[item.fontName] || {};
    const tx = pdfjs.Util.transform(viewport.transform, item.transform);
    return { item, idx, style, tx, angle: Math.atan2(tx[1], tx[0]), fontHeight: Math.hypot(tx[2], tx[3]), vfont: !!style.vertical };
  }).filter(Boolean);

  const ref = { i: 0 };
  const spans = [];
  for (const unit of groupItems(geo, ranges, viewport.scale)) {
    const { style, tx, angle, fontHeight } = unit.g;
    const ascent = style.ascent ? style.ascent : (style.descent ? 1 + style.descent : 0.8);
    const vertical = unit.kind !== 'h';
    const span = document.createElement('span');
    span.className = vertical ? 'pdf-item pdf-vert' : 'pdf-item';
    let left;
    let top;
    if (unit.kind === 'vfont') {
      // Vertical (tategaki) fonts: the text origin is the top centre of the
      // column, so lay the item out as a real vertical line of upright
      // characters, shifted left by half a column below. (Rotating a
      // horizontal line instead leaves the hit boxes beside the glyphs, which
      // made kana unselectable and broke Shift+hover.)
      left = tx[4];
      top = tx[5];
    } else if (unit.kind === 'stack') {
      // Column of horizontal glyphs: start at the first glyph's box.
      left = tx[4];
      top = tx[5] - fontHeight * ascent;
    } else {
      left = tx[4] + fontHeight * ascent * Math.sin(angle);
      top = tx[5] - fontHeight * ascent * Math.cos(angle);
    }
    span.style.left = `${left}px`;
    span.style.top = `${top}px`;
    span.style.fontSize = `${fontHeight}px`;
    span.style.fontFamily = `${JP_LAYER_FONTS}, ${style.fontFamily || 'sans-serif'}`;
    fillItemSpan(span, pageText.slice(unit.range.start, unit.range.end), unit.range, pieces, ref, pageText);
    layer.appendChild(span);
    spans.push({ span, angle, targetLength: unit.targetLength, vertical, shift: unit.kind === 'vfont' ? -fontHeight / 2 : 0 });
  }
  // Measure once, then write transforms (avoids layout thrashing).
  const sizes = spans.map(({ span, vertical }) => {
    const r = span.getBoundingClientRect();
    return vertical ? r.height : r.width;
  });
  spans.forEach(({ span, angle, targetLength, vertical, shift }, i) => {
    const len = sizes[i];
    const s = len > 0 && targetLength > 0 ? targetLength / len : 1;
    const parts = [];
    if (Math.abs(angle) > 1e-3) parts.push(`rotate(${angle}rad)`);
    if (shift) parts.push(`translateX(${shift}px)`);
    if (Math.abs(s - 1) > 0.01) parts.push(vertical ? `scaleY(${s})` : `scaleX(${s})`);
    if (parts.length) span.style.transform = parts.join(' ');
  });
  // Drag-selection helper (as in PDF.js): while the mouse is down, a blank
  // layer behind the text catches the pointer in gaps between items so the
  // selection doesn't jump to the start of the page.
  const end = document.createElement('div');
  end.className = 'endOfContent';
  layer.appendChild(end);
}

/** Selection helper events for a text layer (see buildTextLayer). */
function wireTextLayer(layer) {
  const stop = () => layer.classList.remove('selecting');
  layer.addEventListener('mousedown', () => {
    layer.classList.add('selecting');
    document.addEventListener('mouseup', stop, { once: true, capture: true });
  });
}

/** Tokenize a page's text in the background worker (no-op if the tokenizer is unavailable). */
async function preparePage(page) {
  if (!isTokenizerReady()) return;
  try {
    await prepareTexts([page.pageText], { breakOnNewline: true });
  } catch (err) {
    console.warn('Tokenizing page failed', err);
  }
}

async function addTextLayer(page, token) {
  await preparePage(page);
  if (token !== state.loadToken) return;
  const layer = document.createElement('div');
  layer.className = 'textLayer';
  layer.lang = 'ja';
  // Attach first: buildTextLayer measures the spans to stretch them over the
  // glyphs, which only works once they are laid out in the document.
  const old = page.el.querySelector('.textLayer');
  if (old) old.replaceWith(layer);
  else page.el.appendChild(layer);
  buildTextLayer(page, page.viewport, layer);
  wireTextLayer(layer);
}

async function buildTextView(page, token) {
  await preparePage(page);
  if (token !== state.loadToken) return;
  const div = document.createElement('div');
  div.className = 'pdf-textview reader';
  div.lang = 'ja';
  let content;
  try {
    content = isTokenizerReady() ? renderAnnotated(page.pageText, app.knownWords) : document.createTextNode(page.pageText);
  } catch {
    content = document.createTextNode(page.pageText);
  }
  div.appendChild(content);
  const old = page.el.querySelector('.pdf-textview');
  if (old) old.replaceWith(div);
  else page.el.appendChild(div);
}

/** Rebuild only the annotation layers of rendered pages (canvases are kept), one page at a time. */
async function reannotateRendered() {
  const token = state.loadToken;
  for (const page of state.pages) {
    if (token !== state.loadToken) return;
    if (!page.rendered) continue;
    if (page.el.classList.contains('textview-mode')) await buildTextView(page, token);
    else if (page.viewport) await addTextLayer(page, token);
  }
}

async function ensureTextContent(page) {
  if (page.textContent) return;
  const pdfPage = await state.doc.getPage(page.num);
  const textContent = await pdfPage.getTextContent({ includeMarkedContent: true });
  await applyActualText(state.doc, pdfPage, textContent);
  cleanTextItems(textContent);
  page.textContent = textContent;
  const { text, ranges } = buildPageText(page.textContent.items);
  page.pageText = text;
  page.ranges = ranges;
}

async function renderPage(page) {
  if (page.rendered || page.rendering) return;
  page.rendering = true;
  const token = state.loadToken;
  const el = page.el;
  try {
    // Wait (briefly) for the tokenizer so the first render is annotated.
    if (!isTokenizerReady()) await Promise.race([loadTokenizer().catch(() => null), new Promise((r) => setTimeout(r, 8000))]);
    const pdfPage = await state.doc.getPage(page.num);
    await ensureTextContent(page);
    if (token !== state.loadToken) return;
    el.textContent = '';
    el.appendChild(Object.assign(document.createElement('span'), { className: 'page-label', textContent: String(page.num) }));

    if (app.settings.pdfTextView) {
      el.classList.add('textview-mode');
      await buildTextView(page, token);
    } else {
      el.classList.remove('textview-mode');
      const scale = state.baseScale * state.zoom;
      const viewport = pdfPage.getViewport({ scale });
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      el.style.width = `${Math.floor(viewport.width)}px`;
      el.style.height = `${Math.floor(viewport.height)}px`;
      el.appendChild(canvas);
      const ctx = canvas.getContext('2d', { alpha: false });
      await pdfPage.render({
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      }).promise;
      if (token !== state.loadToken) return;
      page.viewport = viewport;
      await addTextLayer(page, token);
    }
    page.rendered = true;
  } catch (err) {
    if (token === state.loadToken) {
      console.error(err);
      el.textContent = `Page ${page.num} failed to render: ${err.message}`;
    }
  } finally {
    page.rendering = false;
  }
}

function sizePlaceholder(page) {
  const el = page.el;
  el.textContent = '';
  if (app.settings.pdfTextView) {
    el.classList.add('textview-mode');
    el.style.width = '';
    el.style.height = '';
    el.style.minHeight = '120px';
  } else {
    el.classList.remove('textview-mode');
    el.style.minHeight = '';
    const scale = state.baseScale * state.zoom;
    el.style.width = `${Math.floor(page.width * scale)}px`;
    el.style.height = `${Math.floor(page.height * scale)}px`;
  }
  el.appendChild(Object.assign(document.createElement('div'), { className: 'page-loading', textContent: `Page ${page.num}…` }));
}

function computeBaseScale() {
  const first = state.pages[0];
  if (!first) return 1;
  const avail = Math.max(240, ui.container.clientWidth - 8);
  return Math.min(avail / first.width, 2.5);
}

/** Re-render all pages (zoom change, mode change, known-word change). */
function relayout() {
  if (!state.doc) return;
  state.loadToken += 1;
  state.baseScale = computeBaseScale();
  state.lastWidth = ui.container.clientWidth;
  for (const page of state.pages) {
    page.rendered = false;
    page.rendering = false;
    sizePlaceholder(page);
  }
  observePages();
  updateZoomIndicator();
}

function observePages() {
  if (state.observer) state.observer.disconnect();
  state.observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const page = state.pages[Number(entry.target.dataset.index)];
      if (page && !page.rendered) renderPage(page);
    }
  }, { root: null, rootMargin: '800px 0px' });
  for (const page of state.pages) state.observer.observe(page.el);
}

function updateZoomIndicator() {
  const z = isEpubOpen() ? (Number(app.settings.epubZoom) || 1) : state.zoom;
  ui.zoomInd.textContent = `${Math.round(z * 100)}%`;
}

/** Show the toolbar controls that apply to the open book (PDF or EPUB). */
function syncToolbar() {
  const epub = epubInfo();
  ui.textViewLabel.hidden = !!epub;
  ui.epubControls.hidden = !epub;
  if (epub) {
    ui.toc.textContent = '';
    epub.labels.forEach((label, i) => ui.toc.appendChild(Object.assign(document.createElement('option'), { value: String(i), textContent: label })));
    ui.toc.value = String(epub.index);
    ui.toc.title = epub.labels[epub.index] || 'Go to section';
    ui.writing.value = app.settings.epubWriting || 'auto';
    ui.layout.value = epub.paged ? 'pages' : 'scroll';
    ui.name.textContent = epub.title;
    ui.name.title = epub.title;
  }
  const pagesNav = !epub || epub.paged;
  ui.prev.title = pagesNav ? 'Previous page' : 'Previous section';
  ui.next.title = pagesNav ? 'Next page' : 'Next section';
  updateZoomIndicator();
  updatePageIndicator();
}

function updatePageIndicator() {
  queueMicrotask(() => { if (ui.focusInd) ui.focusInd.textContent = ui.pageInd.textContent; });
  const epub = epubInfo();
  if (epub) {
    const sec = `§${epub.index + 1}/${epub.count}`;
    ui.pageInd.textContent = epub.paged && epub.pages ? `p. ${epub.page + 1}/${epub.pages} · ${sec}` : sec;
    ui.pageInd.title = epub.paged ? 'Page in this section · section in the book' : 'Section in the book';
    return;
  }
  ui.pageInd.title = '';
  if (!state.doc) { ui.pageInd.textContent = '– / –'; return; }
  const offset = (ui.toolbar?.getBoundingClientRect().bottom || 0) + 10;
  let current = 1;
  for (const page of state.pages) {
    const r = page.el.getBoundingClientRect();
    if (r.top <= offset + 40) current = page.num;
    else break;
  }
  state.current = current;
  ui.pageInd.textContent = `${current} / ${state.doc.numPages}`;
}

function goToPage(num) {
  const page = state.pages[Math.max(0, Math.min(state.pages.length - 1, num - 1))];
  if (!page) return;
  const offset = (ui.toolbar?.getBoundingClientRect().bottom || 0) + 8;
  const y = window.scrollY + page.el.getBoundingClientRect().top - offset;
  window.scrollTo({ top: y, behavior: 'smooth' });
}

/* ------------------------------------------------------------------------ */
/* Loading                                                                   */
/* ------------------------------------------------------------------------ */

async function closePdf() {
  if (state.observer) state.observer.disconnect();
  if (state.doc) { try { await state.doc.destroy(); } catch { /* ignore */ } }
  state.doc = null;
  state.pages = [];
  state.loadToken += 1;
}

export async function openPdf(file) {
  const pdfjs = getPdfjs();
  hidePopup();
  closeEpub();
  await closePdf();
  syncToolbar();
  ui.container.textContent = '';
  ui.container.appendChild(Object.assign(document.createElement('div'), { className: 'empty-state', textContent: `Loading ${file.name}…` }));
  ui.name.textContent = file.name;
  ui.name.title = file.name;

  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({
    data,
    cMapUrl: `${PDFJS_BASE}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_BASE}/standard_fonts/`,
  }).promise;
  state.doc = doc;
  ui.container.textContent = '';
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    const vp = p.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.dataset.index = String(i - 1);
    ui.container.appendChild(el);
    state.pages.push({ num: i, el, width: vp.width, height: vp.height, rendered: false, rendering: false, textContent: null, pageText: '', ranges: [] });
  }
  relayout();
  syncToolbar();
  window.scrollTo({ top: 0 });
  app.toast(`Opened ${file.name} (${doc.numPages} pages).`);
}

/* ------------------------------------------------------------------------ */
/* Full screen (focus mode)                                                  */
/* ------------------------------------------------------------------------ */

let enteredFullscreen = false;

function isFocusMode() {
  return document.documentElement.classList.contains('focus-mode');
}

/**
 * Focus mode hides the app bar and toolbar so only the book is left, with a
 * slim page bar at the bottom. It also asks for browser full screen where
 * that's available (not on iPhone), so on a phone it looks like a reader app.
 */
function setFocusMode(on) {
  if (on === isFocusMode()) return;
  const root = document.documentElement;
  root.classList.toggle('focus-mode', on);
  hidePopup();
  if (on) {
    if (root.requestFullscreen && !document.fullscreenElement) {
      root.requestFullscreen({ navigationUI: 'hide' }).then(() => { enteredFullscreen = true; }).catch(() => {});
    }
  } else if (document.fullscreenElement && enteredFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
  if (!on) enteredFullscreen = false;
  app.emit('focus-changed', on);
  // The page width and height change: lay the book out again.
  requestAnimationFrame(() => {
    if (state.doc) {
      const keep = state.current;
      relayout();
      requestAnimationFrame(() => goToPage(keep));
    } else if (isEpubOpen()) {
      relayoutEpub();
    }
    updatePageIndicator();
  });
}

function initFocusMode() {
  ui.focus.addEventListener('click', () => setFocusMode(true));
  ui.focusExit.addEventListener('click', () => setFocusMode(false));
  document.addEventListener('fullscreenchange', () => {
    // Leaving browser full screen (Esc, back gesture) also leaves focus mode.
    if (!document.fullscreenElement && enteredFullscreen) setFocusMode(false);
  });
  // Esc leaves focus mode, unless it is closing the dictionary popup.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isFocusMode() || isPopupOpen()) return;
    if (document.querySelector('.settings-drawer.open')) return;
    setFocusMode(false);
  }, true);
  app.on('mode-changed', (mode) => { if (mode !== 'pdf') setFocusMode(false); });
  // Shortcuts that only apply in the E-books tab with a book open.
  const inBooks = () => app.settings.mode === 'pdf' && (!!state.doc || isEpubOpen());
  const press = (btn) => {
    if (!inBooks() || !btn || btn.disabled) return false;
    btn.click();
    return true;
  };
  onShortcut('focus', () => {
    if (!inBooks()) return false;
    setFocusMode(!isFocusMode());
    return true;
  });
  onShortcut('nextPage', () => press(ui.next));
  onShortcut('prevPage', () => press(ui.prev));
}

/* ------------------------------------------------------------------------ */
/* Init                                                                      */
/* ------------------------------------------------------------------------ */

export function initPdfReader(appCtx) {
  app = appCtx;
  const $ = (id) => document.getElementById(id);
  Object.assign(ui, {
    file: $('pdf-file'),
    name: $('pdf-name'),
    container: $('pdf-container'),
    prev: $('pdf-prev'),
    next: $('pdf-next'),
    pageInd: $('pdf-page-ind'),
    zoomIn: $('pdf-zoom-in'),
    zoomOut: $('pdf-zoom-out'),
    zoomInd: $('pdf-zoom-ind'),
    textView: $('pdf-textview'),
    textViewLabel: $('pdf-textview').closest('label'),
    epubControls: $('epub-controls'),
    toc: $('epub-toc'),
    writing: $('epub-writing'),
    layout: $('epub-layout'),
    toolbar: document.querySelector('#view-pdf .toolbar'),
    focus: $('pdf-focus'),
    focusInd: $('focus-ind'),
    focusExit: $('focus-exit'),
  });
  initFocusMode();
  initEpubReader(app, { container: ui.container, onChange: syncToolbar });
  state.zoom = Number(app.settings.pdfZoom) || 1;
  ui.textView.checked = !!app.settings.pdfTextView;
  updateZoomIndicator();
  attachLookup(ui.container);

  ui.file.addEventListener('change', async () => {
    const file = ui.file.files[0];
    if (!file) return;
    const epub = /\.epub$/i.test(file.name) || file.type === 'application/epub+zip';
    const kind = epub ? 'EPUB' : 'PDF';
    try {
      if (epub) {
        hidePopup();
        await closePdf();
        ui.name.textContent = file.name;
        ui.name.title = file.name;
        await openEpub(file);
        window.scrollTo({ top: 0 });
      } else {
        await openPdf(file);
      }
    } catch (err) {
      console.error(err);
      closeEpub();
      ui.container.textContent = '';
      ui.container.appendChild(Object.assign(document.createElement('div'), { className: 'empty-state', textContent: `Could not open ${kind}: ${err.message}` }));
      app.toast(`Could not open ${kind}: ${err.message}`, 'error');
      syncToolbar();
    } finally {
      ui.file.value = '';
    }
  });

  const setZoom = (z) => {
    if (isEpubOpen()) {
      app.settings.epubZoom = Math.max(0.5, Math.min(3, Math.round(z * 10) / 10));
      app.saveSettings();
      updateZoomIndicator();
      relayoutEpub();
      return;
    }
    state.zoom = Math.max(0.5, Math.min(3, Math.round(z * 10) / 10));
    app.settings.pdfZoom = state.zoom;
    app.saveSettings();
    const keep = state.current;
    relayout();
    requestAnimationFrame(() => goToPage(keep));
  };
  const zoomNow = () => (isEpubOpen() ? Number(app.settings.epubZoom) || 1 : state.zoom);
  ui.zoomIn.addEventListener('click', () => setZoom(zoomNow() + 0.1));
  ui.zoomOut.addEventListener('click', () => setZoom(zoomNow() - 0.1));
  ui.prev.addEventListener('click', () => (isEpubOpen() ? prevPage() : goToPage(state.current - 1)));
  ui.next.addEventListener('click', () => (isEpubOpen() ? nextPage() : goToPage(state.current + 1)));
  ui.toc.addEventListener('change', () => goSection(Number(ui.toc.value)));
  ui.writing.addEventListener('change', () => {
    app.settings.epubWriting = ui.writing.value;
    app.saveSettings();
    relayoutEpub();
  });
  ui.layout.addEventListener('change', () => {
    app.settings.epubLayout = ui.layout.value;
    app.saveSettings();
    relayoutEpub();
  });
  ui.textView.addEventListener('change', () => {
    app.settings.pdfTextView = ui.textView.checked;
    app.saveSettings();
    const keep = state.current;
    relayout();
    requestAnimationFrame(() => goToPage(keep));
  });

  window.addEventListener('scroll', () => {
    if (app.settings.mode === 'pdf' && state.doc) updatePageIndicator();
  }, { passive: true });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state.doc && app.settings.mode === 'pdf' && Math.abs(ui.container.clientWidth - state.lastWidth) > 40) relayout();
    }, 250);
  });

  // Re-annotate when known words change or the tokenizer becomes ready.
  let reannotateTimer = null;
  const reannotate = () => {
    if (!state.doc && !isEpubOpen()) return;
    clearTimeout(reannotateTimer);
    reannotateTimer = setTimeout(() => {
      if (app.settings.mode !== 'pdf') state.needsReannotate = true;
      else if (isEpubOpen()) reannotateEpub();
      else reannotateRendered();
    }, 300);
  };
  app.on('known-changed', reannotate);
  app.on('tokenizer-ready', reannotate);
  app.on('mode-changed', (mode) => {
    if (mode === 'pdf' && isEpubOpen() && state.needsReannotate) {
      state.needsReannotate = false;
      reannotateEpub();
    }
    if (mode !== 'pdf' || !state.doc) return;
    if (Math.abs(ui.container.clientWidth - state.lastWidth) > 40) {
      state.needsReannotate = false;
      relayout();
    } else if (state.needsReannotate) {
      state.needsReannotate = false;
      reannotateRendered();
    }
    updatePageIndicator();
  });
}
