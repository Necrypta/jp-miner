// js/tokenizer-worker.js
// Classic Web Worker that builds and runs kuromoji.js off the main thread, so the
// ~17 MB dictionary download/gunzip/build never blocks the page.
/* global kuromoji */

const KUROMOJI_URL = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/build/kuromoji.js';

let tokenizer = null;
let building = false;

function fail(message) {
  building = false;
  self.postMessage({ type: 'error', message });
}

/**
 * kuromoji joins its dictionary URLs with a path helper that collapses
 * "https://host" into "https:/host". On an https page (e.g. GitHub Pages) the
 * browser then resolves that against the page's own origin and requests
 * "https://<page-host>/cdn.jsdelivr.net/...", which 404s. Repair the URL, and
 * report failed downloads ourselves: kuromoji misses errors served over HTTP/2,
 * where the status text is empty, and would otherwise wait forever.
 */
function patchXhr() {
  const proto = self.XMLHttpRequest.prototype;
  if (proto.jpMinerPatched) return;
  const open = proto.open;
  proto.open = function patchedOpen(method, url, ...rest) {
    const fixed = typeof url === 'string' ? url.replace(/^(https?):\/(?!\/)/i, '$1://') : url;
    this.addEventListener('load', () => {
      if (this.status !== 200 && this.status !== 0) fail(`Dictionary download failed (HTTP ${this.status}) for ${fixed}`);
    });
    this.addEventListener('error', () => fail(`Dictionary download failed (network error) for ${fixed}`));
    return open.call(this, method, fixed, ...rest);
  };
  proto.jpMinerPatched = true;
}

// Uncaught exceptions during the build (e.g. a corrupt download) would otherwise
// leave the page waiting forever.
self.addEventListener('error', (e) => {
  if (!tokenizer) fail(`Tokenizer build failed: ${e.message}`);
});

function slim(tokens) {
  return tokens.map((t) => ({
    surface_form: t.surface_form,
    basic_form: t.basic_form,
    reading: t.reading,
    pos: t.pos,
    pos_detail_1: t.pos_detail_1,
    pos_detail_2: t.pos_detail_2,
    word_type: t.word_type,
  }));
}

function init(dicPath) {
  if (tokenizer) { self.postMessage({ type: 'ready' }); return; }
  if (building) return;
  building = true;
  try {
    patchXhr();
    if (typeof kuromoji === 'undefined') importScripts(KUROMOJI_URL);
  } catch (err) {
    building = false;
    self.postMessage({ type: 'error', message: `Could not load kuromoji.js in the worker: ${err.message}` });
    return;
  }
  kuromoji.builder({ dicPath }).build((err, built) => {
    building = false;
    if (err) {
      self.postMessage({ type: 'error', message: err.message || String(err) });
      return;
    }
    tokenizer = built;
    self.postMessage({ type: 'ready' });
  });
}

self.onmessage = (e) => {
  const msg = e.data || {};
  if (msg.type === 'init') {
    init(msg.dicPath);
  } else if (msg.type === 'tokenize') {
    if (!tokenizer) {
      self.postMessage({ type: 'result', id: msg.id, error: 'Tokenizer is not ready.' });
      return;
    }
    try {
      const results = msg.texts.map((t) => slim(tokenizer.tokenize(t)));
      self.postMessage({ type: 'result', id: msg.id, results });
    } catch (err) {
      self.postMessage({ type: 'result', id: msg.id, error: err.message || String(err) });
    }
  }
};
