// js/tokenizer-worker.js
// Classic Web Worker that builds and runs kuromoji.js off the main thread, so the
// ~17 MB dictionary download/gunzip/build never blocks the page.
/* global kuromoji */

const KUROMOJI_URL = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/build/kuromoji.js';

let tokenizer = null;
let building = false;

function slim(tokens) {
  return tokens.map((t) => ({
    surface_form: t.surface_form,
    basic_form: t.basic_form,
    reading: t.reading,
    pos: t.pos,
    pos_detail_1: t.pos_detail_1,
  }));
}

function init(dicPath) {
  if (tokenizer) { self.postMessage({ type: 'ready' }); return; }
  if (building) return;
  building = true;
  try {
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
