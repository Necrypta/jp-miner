// js/main.js
// App bootstrap, settings/state (localStorage), mode switching and the
// VN texthooker reader (clipboard polling, WebSocket, manual input, cleaner).

import { loadTokenizer, isTokenizerReady, renderAnnotated, renderPlain, prepareTexts, tokenizerBackend } from './tokenizer.js';
import { initDictionary, attachLookup, hidePopup } from './dictionary.js';
import { initAnki } from './anki.js';
import { initPdfReader } from './pdf-reader.js';
import { initTriage } from './triage.js';

const SETTINGS_KEY = 'jpminer.settings';
const LINES_KEY = 'jpminer.vnLines';
const MAX_LINES = 500;
const PERSIST_LINES = 200;

const DEFAULT_SETTINGS = {
  mode: 'vn',
  fontSize: 24,
  lineHeight: 1.8,
  shiftHover: true,
  ankiUrl: 'http://127.0.0.1:8765',
  deck: '',
  knownSource: '__target__',
  knownExcludeSuspended: true,
  model: '',
  fieldWord: '',
  fieldDef: '',
  fieldSent: '',
  dailyCap: 20,
  onlineFallback: true,
  corsProxy: 'https://corsproxy.io/?url=',
  cleanerEnabled: true,
  cleanSpeaker: true,
  cleanLineBreaks: true,
  cleanDupes: true,
  clipboardPoll: false,
  pollInterval: 400,
  wsUrl: 'ws://localhost:6677',
  wsEnabled: false,
  pdfZoom: 1,
  pdfTextView: false,
};

const SAMPLE_LINES = [
  '【ユウキ】「おはよう。今日はずいぶん早いね」',
  '【ハルカ】「うん、昨日の夜はなかなか眠れなくて……」',
  '【ハルカ】「うん、昨日の夜はなかなか眠れなくて……」',
  '窓の外では、桜の花びらが静かに舞い落ちていた。',
  '【ユウキ】「じゃあ、東京駅で待ち合わせしようか。\n遅刻しないでね」',
  '彼女の微笑みには、どこか儚げな憂いが漂っていた。',
  '【先生】「この問題を解ける人はいますか？」',
  '俺は躊躇いながらも、ゆっくりと手を挙げた。',
  '【ハルカ】「ねえ、放課後に図書館で一緒に勉強しない？」',
  '夕焼けに染まった校舎が、まるで別の世界のように見えた。',
];

/* ------------------------------------------------------------------------ */
/* App context                                                               */
/* ------------------------------------------------------------------------ */

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return { ...DEFAULT_SETTINGS, ...(saved && typeof saved === 'object' ? saved : {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

const listeners = new Map();
let toastTimer = null;

const app = {
  settings: loadSettings(),
  knownWords: new Set(),
  saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(app.settings)); } catch (err) { console.warn('Could not save settings', err); }
  },
  on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event).delete(fn);
  },
  emit(event, detail) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try { fn(detail); } catch (err) { console.error(`Listener for "${event}" failed`, err); }
    }
  },
  toast(message, kind = '') {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = message;
    t.className = `toast ${kind}`.trim();
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'error' ? 6000 : 3000);
  },
  isTokenizerReady,
};

// Expose for debugging in the console.
window.jpMiner = app;

/* ------------------------------------------------------------------------ */
/* Display settings & settings drawer                                        */
/* ------------------------------------------------------------------------ */

function applyDisplaySettings() {
  const root = document.documentElement;
  root.style.setProperty('--reader-font-size', `${app.settings.fontSize}px`);
  root.style.setProperty('--reader-line-height', String(app.settings.lineHeight));
  const fs = document.getElementById('out-font-size');
  const lh = document.getElementById('out-line-height');
  if (fs) fs.textContent = `${app.settings.fontSize}px`;
  if (lh) lh.textContent = Number(app.settings.lineHeight).toFixed(1);
}

function initSettingsDrawer() {
  const drawer = document.getElementById('settings-drawer');
  const backdrop = document.getElementById('drawer-backdrop');
  const toggle = document.getElementById('settings-toggle');
  const close = document.getElementById('settings-close');
  const setOpen = (open) => {
    drawer.classList.toggle('open', open);
    drawer.setAttribute('aria-hidden', String(!open));
    toggle.setAttribute('aria-expanded', String(open));
    backdrop.hidden = !open;
    if (open) hidePopup();
  };
  toggle.addEventListener('click', () => setOpen(!drawer.classList.contains('open')));
  close.addEventListener('click', () => setOpen(false));
  backdrop.addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawer.classList.contains('open')) setOpen(false); });

  const s = app.settings;
  const bindRange = (id, key, parse) => {
    const input = document.getElementById(id);
    input.value = s[key];
    input.addEventListener('input', () => {
      s[key] = parse(input.value);
      applyDisplaySettings();
    });
    input.addEventListener('change', () => app.saveSettings());
  };
  bindRange('set-font-size', 'fontSize', (v) => parseInt(v, 10));
  bindRange('set-line-height', 'lineHeight', (v) => Math.round(parseFloat(v) * 10) / 10);

  const bindCheck = (id, key, after) => {
    const input = document.getElementById(id);
    input.checked = !!s[key];
    input.addEventListener('change', () => {
      s[key] = input.checked;
      app.saveSettings();
      if (after) after();
    });
  };
  bindCheck('set-shift-hover', 'shiftHover');
  bindCheck('set-clean-speaker', 'cleanSpeaker');
  bindCheck('set-clean-linebreaks', 'cleanLineBreaks');
  bindCheck('set-clean-dupes', 'cleanDupes');

  const poll = document.getElementById('set-poll-interval');
  poll.value = s.pollInterval;
  poll.addEventListener('change', () => {
    s.pollInterval = Math.max(150, Math.min(5000, parseInt(poll.value, 10) || 400));
    poll.value = s.pollInterval;
    app.saveSettings();
    if (s.clipboardPoll) { stopClipboardPolling(); startClipboardPolling(); }
  });
  const ws = document.getElementById('set-ws-url');
  ws.value = s.wsUrl;
  ws.addEventListener('change', () => {
    s.wsUrl = ws.value.trim() || DEFAULT_SETTINGS.wsUrl;
    ws.value = s.wsUrl;
    app.saveSettings();
    if (s.wsEnabled) { disconnectWebSocket(); connectWebSocket(); }
  });

  applyDisplaySettings();
}

/* ------------------------------------------------------------------------ */
/* Mode switching                                                            */
/* ------------------------------------------------------------------------ */

function setMode(mode) {
  if (!['vn', 'pdf', 'triage'].includes(mode)) mode = 'vn';
  app.settings.mode = mode;
  app.saveSettings();
  for (const btn of document.querySelectorAll('.mode-btn')) {
    btn.setAttribute('aria-selected', String(btn.dataset.mode === mode));
  }
  for (const view of document.querySelectorAll('.view')) {
    view.hidden = view.dataset.view !== mode;
  }
  hidePopup();
  app.emit('mode-changed', mode);
}

function initModeSwitcher() {
  for (const btn of document.querySelectorAll('.mode-btn')) {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  }
  setMode(app.settings.mode);
}

/* ------------------------------------------------------------------------ */
/* VN texthooker                                                             */
/* ------------------------------------------------------------------------ */

const vn = {
  log: null,
  lines: [],
  lastRaw: '',
  pollTimer: null,
  polling: false,
  lastClipboard: null,
  ws: null,
  wsRetry: null,
};

/**
 * Clean a raw hooked line according to the cleaner settings.
 * @returns {string} cleaned text ('' if nothing remains)
 */
export function cleanLine(raw) {
  const s = app.settings;
  let t = String(raw ?? '').replace(/\r\n?/g, '\n');
  if (!s.cleanerEnabled) return t.trim();
  if (s.cleanSpeaker) {
    t = t.replace(/【[^】\n]{0,40}】/g, '');
    t = t.replace(/^\s*[\[［][^\]］\n]{1,20}[\]］]\s*(?=[「『（(])/u, '');
  }
  if (s.cleanLineBreaks) t = t.replace(/[ \t　]*\n+[ \t　]*/g, '');
  t = t.replace(/[ \t]+$/gm, '').trim();
  return t;
}

function persistLines() {
  try { localStorage.setItem(LINES_KEY, JSON.stringify(vn.lines.slice(-PERSIST_LINES))); } catch { /* quota */ }
}

const RENDER_CHUNK = 40;
let renderGen = 0;

/** Fill a line element: annotated if the tokens are already prepared, plain otherwise. */
function fillLine(div, text) {
  div.textContent = '';
  let frag;
  try {
    frag = isTokenizerReady() ? renderAnnotated(text, app.knownWords) : renderPlain(text);
  } catch {
    frag = renderPlain(text); // not prepared yet
  }
  div.appendChild(frag);
}

function makeLineElement() {
  const div = document.createElement('div');
  div.className = 'vn-line';
  div.lang = 'ja';
  return div;
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

function updateEmptyState() {
  const empty = vn.log.querySelector('.vn-empty');
  if (vn.lines.length && empty) empty.remove();
  if (!vn.lines.length && !empty) {
    vn.log.appendChild(Object.assign(document.createElement('div'), {
      className: 'vn-empty',
      textContent: 'Hooked lines appear here. Enable clipboard polling for Textractor, paste text below, or load the sample lines.',
    }));
  }
}

function markLatest() {
  const prev = vn.log.querySelectorAll('.vn-line.latest');
  prev.forEach((el) => el.classList.remove('latest'));
  const last = vn.log.querySelector('.vn-line:last-of-type');
  if (last) last.classList.add('latest');
}

/** Append one line: shown as plain text at once, annotated once tokenized in the background. */
function appendLineElement(text) {
  const div = makeLineElement();
  div.textContent = text;
  vn.log.appendChild(div);
  while (vn.log.querySelectorAll('.vn-line').length > MAX_LINES) vn.log.querySelector('.vn-line').remove();
  markLatest();
  if (isTokenizerReady()) {
    prepareTexts([text])
      .then(() => { if (div.isConnected) fillLine(div, text); })
      .catch((err) => console.warn('Tokenizing line failed', err));
  }
}

function scrollToBottom() {
  vn.log.scrollTop = vn.log.scrollHeight;
}

/**
 * Add a hooked/pasted line to the reader.
 * @returns {boolean} whether a line was added
 */
export function addLine(raw) {
  const text = cleanLine(raw);
  if (!text) return false;
  const s = app.settings;
  if (s.cleanerEnabled && s.cleanDupes && vn.lines.length && vn.lines[vn.lines.length - 1] === text) return false;
  vn.lines.push(text);
  if (vn.lines.length > MAX_LINES) vn.lines.splice(0, vn.lines.length - MAX_LINES);
  const nearBottom = vn.log.scrollHeight - vn.log.scrollTop - vn.log.clientHeight < 120;
  updateEmptyState();
  appendLineElement(text);
  if (nearBottom || vn.lines.length === 1) scrollToBottom();
  persistLines();
  return true;
}

/**
 * Re-render every line (known words changed / tokenizer became ready).
 * Tokenization runs in the worker; DOM building is spread across frames
 * into a detached container and swapped in once, so the page never stalls.
 */
async function rerenderAllLines() {
  const gen = ++renderGen;
  const lines = vn.lines.slice();
  if (isTokenizerReady() && lines.length) {
    try {
      await prepareTexts(lines);
    } catch (err) {
      console.warn('Tokenizing lines failed', err);
    }
    if (gen !== renderGen) return;
  }
  const holder = document.createDocumentFragment();
  for (let i = 0; i < lines.length; i += RENDER_CHUNK) {
    for (const line of lines.slice(i, i + RENDER_CHUNK)) {
      const div = makeLineElement();
      fillLine(div, line);
      holder.appendChild(div);
    }
    if (i + RENDER_CHUNK < lines.length) {
      await nextFrame();
      if (gen !== renderGen) return;
    }
  }
  const atBottom = vn.log.scrollHeight - vn.log.scrollTop - vn.log.clientHeight < 120;
  const keepTop = vn.log.scrollTop;
  vn.log.replaceChildren(holder);
  markLatest();
  updateEmptyState();
  if (atBottom) scrollToBottom();
  else vn.log.scrollTop = keepTop;
}

let rerenderQueued = false;
function scheduleRerender() {
  if (rerenderQueued) return;
  rerenderQueued = true;
  requestAnimationFrame(() => {
    rerenderQueued = false;
    rerenderAllLines();
  });
}

function setHookStatus(msg) {
  const el = document.getElementById('vn-hook-status');
  if (el) el.textContent = msg;
}

function refreshHookStatus() {
  const parts = [];
  if (vn.polling) parts.push(document.hasFocus() ? 'Clipboard: listening' : 'Clipboard: waiting for window focus');
  if (vn.ws) parts.push(vn.ws.readyState === WebSocket.OPEN ? 'WebSocket: connected' : 'WebSocket: connecting…');
  setHookStatus(parts.join(' · '));
}

/* ---- Clipboard polling (Textractor "Copy to Clipboard") ---- */

// Firefox only lets pages read the clipboard right after a click/keypress and
// shows a "Paste" confirmation menu at the mouse pointer for text copied from
// other apps. Polling would keep opening that menu, which swallows clicks and
// keys on the page, so polling is not offered there.
const IS_FIREFOX = /\bFirefox\//.test(navigator.userAgent);
const FIREFOX_CLIPBOARD_MSG = 'Clipboard polling does not work in Firefox: it asks for permission on every read. '
  + 'Use the "Clipboard Inserter" browser extension or the WebSocket option instead (see README).';
const CLIPBOARD_READ_TIMEOUT_MS = 1500;

function disableClipboardPolling(message) {
  stopClipboardPolling();
  const toggle = document.getElementById('vn-clipboard-toggle');
  if (toggle) toggle.checked = false;
  app.settings.clipboardPoll = false;
  app.saveSettings();
  app.toast(message, 'error');
}

async function pollClipboardOnce() {
  if (!vn.polling || document.hidden) return;
  if (!document.hasFocus()) { refreshHookStatus(); return; }
  try {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'PromptTimeout' })), CLIPBOARD_READ_TIMEOUT_MS);
    });
    const text = await Promise.race([navigator.clipboard.readText(), timeout]).finally(() => clearTimeout(timer));
    if (vn.lastClipboard === null) {
      vn.lastClipboard = text; // ignore whatever was on the clipboard before enabling
    } else if (text && text !== vn.lastClipboard) {
      vn.lastClipboard = text;
      if (/[\u3040-\u30ff\u3400-\u9fff]/.test(text)) addLine(text);
    }
    refreshHookStatus();
  } catch (err) {
    if (err && err.name === 'NotAllowedError' && !document.hasFocus()) { refreshHookStatus(); return; }
    if (err && err.name === 'PromptTimeout') {
      disableClipboardPolling('Clipboard polling stopped: the browser is asking for permission on each read. '
        + 'Dismiss its "Paste" prompt, then use the Clipboard Inserter extension or the WebSocket option.');
      return;
    }
    disableClipboardPolling(`Clipboard access denied (${err.message}). Allow clipboard permission for this site.`);
  }
}

function startClipboardPolling() {
  if (IS_FIREFOX) {
    app.toast(FIREFOX_CLIPBOARD_MSG, 'error');
    return false;
  }
  if (!navigator.clipboard || !navigator.clipboard.readText) {
    app.toast('This browser does not support reading the clipboard (navigator.clipboard.readText).', 'error');
    return false;
  }
  stopClipboardPolling();
  vn.polling = true;
  vn.lastClipboard = null;
  const tick = async () => {
    await pollClipboardOnce();
    if (vn.polling) vn.pollTimer = setTimeout(tick, app.settings.pollInterval || 400);
  };
  tick();
  refreshHookStatus();
  return true;
}

function stopClipboardPolling() {
  vn.polling = false;
  clearTimeout(vn.pollTimer);
  vn.pollTimer = null;
  refreshHookStatus();
}

/* ---- WebSocket (Textractor WebSocket extensions) ---- */

function connectWebSocket() {
  disconnectWebSocket();
  let ws;
  try {
    ws = new WebSocket(app.settings.wsUrl);
  } catch (err) {
    app.toast(`WebSocket error: ${err.message}`, 'error');
    return;
  }
  vn.ws = ws;
  ws.addEventListener('open', refreshHookStatus);
  ws.addEventListener('message', (ev) => {
    const data = typeof ev.data === 'string' ? ev.data : '';
    let text = data;
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') text = parsed.sentence || parsed.text || parsed.line || '';
      else if (typeof parsed === 'string') text = parsed;
    } catch { /* plain text */ }
    if (text) addLine(text);
  });
  ws.addEventListener('close', () => {
    if (vn.ws !== ws) return;
    vn.ws = null;
    refreshHookStatus();
    if (app.settings.wsEnabled) {
      setHookStatus('WebSocket: disconnected, retrying…');
      vn.wsRetry = setTimeout(connectWebSocket, 3000);
    }
  });
  refreshHookStatus();
}

function disconnectWebSocket() {
  clearTimeout(vn.wsRetry);
  if (vn.ws) {
    const ws = vn.ws;
    vn.ws = null;
    try { ws.close(); } catch { /* ignore */ }
  }
  refreshHookStatus();
}

/* ---- Clipboard Inserter extension (Firefox & Chrome) ---- */

/**
 * The "Clipboard Inserter" extension watches the clipboard and appends each
 * new text as a <p> element directly under <body>. Pick those up as lines and
 * remove them. The app itself never adds <p> elements to <body>.
 */
function initClipboardInserter() {
  let seen = false;
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE || node.tagName !== 'P' || node.parentNode !== document.body) continue;
        const text = node.textContent || '';
        node.remove();
        if (!text.trim()) continue;
        if (!seen) {
          seen = true;
          app.toast('Receiving lines from the Clipboard Inserter extension.');
        }
        addLine(text);
      }
    }
  });
  observer.observe(document.body, { childList: true });
}

/* ---- VN init ---- */

function initVnReader() {
  vn.log = document.getElementById('vn-log');
  try {
    const saved = JSON.parse(localStorage.getItem(LINES_KEY) || '[]');
    if (Array.isArray(saved)) vn.lines = saved.filter((l) => typeof l === 'string');
  } catch { vn.lines = []; }
  rerenderAllLines();
  scrollToBottom();
  attachLookup(vn.log);

  const form = document.getElementById('vn-form');
  const input = document.getElementById('vn-input');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = input.value;
    if (!raw.trim()) return;
    // Multiple pasted lines become multiple log entries when the line-break cleaner is off.
    const chunks = app.settings.cleanerEnabled && app.settings.cleanLineBreaks ? [raw] : raw.split(/\r?\n/);
    let added = 0;
    for (const c of chunks) if (addLine(c)) added++;
    if (!added) app.toast('Nothing added (empty or duplicate line).');
    input.value = '';
    scrollToBottom();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  document.getElementById('vn-sample').addEventListener('click', () => {
    let added = 0;
    for (const line of SAMPLE_LINES) if (addLine(line)) added++;
    scrollToBottom();
    app.toast(`Loaded ${added} sample lines${added < SAMPLE_LINES.length ? ` (${SAMPLE_LINES.length - added} filtered by the cleaner)` : ''}.`);
  });

  document.getElementById('vn-clear').addEventListener('click', () => {
    vn.lines = [];
    persistLines();
    rerenderAllLines();
    hidePopup();
  });

  const cleanerToggle = document.getElementById('vn-cleaner-toggle');
  cleanerToggle.checked = !!app.settings.cleanerEnabled;
  cleanerToggle.addEventListener('change', () => {
    app.settings.cleanerEnabled = cleanerToggle.checked;
    app.saveSettings();
  });

  const clipToggle = document.getElementById('vn-clipboard-toggle');
  clipToggle.addEventListener('change', () => {
    if (clipToggle.checked) {
      if (!startClipboardPolling()) clipToggle.checked = false;
    } else {
      stopClipboardPolling();
    }
    app.settings.clipboardPoll = clipToggle.checked;
    app.saveSettings();
  });
  if (IS_FIREFOX) {
    clipToggle.checked = false;
    clipToggle.disabled = true;
    clipToggle.closest('label').classList.add('unavailable');
    clipToggle.closest('label').title = FIREFOX_CLIPBOARD_MSG;
    if (app.settings.clipboardPoll) {
      app.settings.clipboardPoll = false;
      app.saveSettings();
    }
  } else if (app.settings.clipboardPoll) {
    clipToggle.checked = true;
    startClipboardPolling();
  }

  initClipboardInserter();

  const wsToggle = document.getElementById('vn-ws-toggle');
  wsToggle.checked = !!app.settings.wsEnabled;
  wsToggle.addEventListener('change', () => {
    app.settings.wsEnabled = wsToggle.checked;
    app.saveSettings();
    if (wsToggle.checked) connectWebSocket();
    else disconnectWebSocket();
  });
  if (app.settings.wsEnabled) connectWebSocket();

  window.addEventListener('focus', refreshHookStatus);
  window.addEventListener('blur', refreshHookStatus);
  app.on('known-changed', scheduleRerender);
  app.on('tokenizer-ready', scheduleRerender);
}

/* ------------------------------------------------------------------------ */
/* Tokenizer bootstrap                                                       */
/* ------------------------------------------------------------------------ */

function initTokenizer() {
  const pill = document.getElementById('tok-status');
  pill.textContent = 'Tokenizer loading…';
  pill.className = 'status-pill';
  loadTokenizer()
    .then(() => {
      pill.textContent = 'Tokenizer ready';
      pill.className = 'status-pill ready';
      pill.title = tokenizerBackend() === 'worker'
        ? 'kuromoji.js (IPADIC) running in a background worker'
        : 'kuromoji.js (IPADIC) running on the main thread (Web Workers unavailable)';
      app.emit('tokenizer-ready');
    })
    .catch((err) => {
      console.error(err);
      pill.textContent = 'Tokenizer failed (tap to retry)';
      pill.className = 'status-pill error';
      pill.title = err.message;
      pill.style.cursor = 'pointer';
      pill.onclick = () => { pill.onclick = null; pill.style.cursor = ''; initTokenizer(); };
      app.toast(`Tokenizer failed to load: ${err.message}`, 'error');
    });
}

/* ------------------------------------------------------------------------ */
/* Boot                                                                      */
/* ------------------------------------------------------------------------ */

function boot() {
  initSettingsDrawer();
  initModeSwitcher();
  initVnReader();
  initDictionary(app);
  initAnki(app);
  initPdfReader(app);
  initTriage(app);
  initTokenizer();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
