/**
 * Backup and restore: moves the data this browser keeps (settings, known and
 * unknown marks, the Anki known-word cache, custom phrases, the CSV queue and
 * e-book positions) to another device as one JSON file.
 *
 * Import merges by default, so two devices can swap files back and forth
 * without losing marks made on either. "Replace" restores the file exactly.
 */

const FORMAT = 'jpminer-backup';
const VERSION = 1;
const SETTINGS_KEY = 'jpminer.settings';
const FLASH_KEY = 'jpminer.backupFlash';

/** localStorage keys carried in a backup (data field → storage key). */
const KEYS = {
  knownWords: 'jpminer.knownWords',
  localKnown: 'jpminer.localKnown',
  localUnknown: 'jpminer.localUnknown',
  names: 'jpminer.names',
  notNames: 'jpminer.notNames',
  customPhrases: 'jpminer.customPhrases',
  csvQueue: 'jpminer.csvQueue',
  epubPos: 'jpminer.epubPos',
};

/** Never leaves the device: the AnkiConnect API key. */
const SECRET_SETTINGS = ['ankiKey'];
/**
 * Specific to one device (Anki address, text hooker, sizes). Imported only if
 * this browser still has the default value, e.g. when restoring a fresh one.
 */
const DEVICE_SETTINGS = ['ankiUrl', 'wsUrl', 'wsEnabled', 'clipboardPoll', 'pollInterval', 'fontSize', 'lineHeight', 'pdfZoom', 'epubZoom', 'pdfTextView'];
/** Not imported at all. */
const SKIP_SETTINGS = ['mode'];

let app = null;
let defaults = {};

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function write(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

const asArray = (v) => (Array.isArray(v) ? v : []);
const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

export function buildBackup() {
  const settings = { ...app.settings };
  for (const k of SECRET_SETTINGS) delete settings[k];
  const data = { settings };
  for (const [name, key] of Object.entries(KEYS)) data[name] = read(key, name === 'epubPos' ? {} : []);
  return { format: FORMAT, version: VERSION, exported: new Date().toISOString(), data };
}

function fileName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `jpminer-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`;
}

function backupFile() {
  const json = JSON.stringify(buildBackup());
  return new File([json], fileName(), { type: 'application/json' });
}

function download() {
  const file = backupFile();
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return file;
}

function canShareFiles() {
  try {
    return !!navigator.canShare && navigator.canShare({ files: [new File(['{}'], 'x.json', { type: 'application/json' })] });
  } catch {
    return false;
  }
}

/** Check a parsed file and return its data, or throw a readable error. */
export function parseBackup(obj) {
  if (!obj || obj.format !== FORMAT || typeof obj.data !== 'object') throw new Error('This is not a JP Miner backup file.');
  if (Number(obj.version) > VERSION) throw new Error('This backup was made by a newer version of JP Miner. Reload the app to update it, then try again.');
  return obj.data;
}

function summarize(data) {
  const n = (v) => asArray(v).length;
  const parts = [
    `${n(data.localKnown)} known and ${n(data.localUnknown)} unknown marks`,
    `${n(data.knownWords).toLocaleString()} words from Anki`,
    `${n(data.names) + n(data.notNames)} name entries`,
    `${n(data.customPhrases)} custom phrases`,
    `${n(data.csvQueue)} queued cards`,
    `${Object.keys(asObject(data.epubPos)).length} e-book positions`,
  ];
  return parts.join(', ');
}

function mergeSettings(current, incoming) {
  const out = { ...current };
  for (const [k, v] of Object.entries(asObject(incoming))) {
    if (SKIP_SETTINGS.includes(k) || SECRET_SETTINGS.includes(k)) continue;
    if (DEVICE_SETTINGS.includes(k) && JSON.stringify(current[k]) !== JSON.stringify(defaults[k])) continue;
    out[k] = v;
  }
  return out;
}

/** Merge or replace the stored data with a backup's. Pure apart from storage. */
export function applyBackup(data, { replace = false, settings = true } = {}) {
  const inKnown = asArray(data.localKnown).filter((w) => typeof w === 'string');
  const inUnknown = asArray(data.localUnknown).filter((w) => typeof w === 'string');
  const inNames = asArray(data.names).filter((w) => typeof w === 'string');
  const inNotNames = asArray(data.notNames).filter((w) => typeof w === 'string');
  const inAnki = asArray(data.knownWords).filter((w) => typeof w === 'string');
  const inPhrases = asArray(data.customPhrases);
  const inQueue = asArray(data.csvQueue).filter((q) => q && typeof q.word === 'string');
  const inPos = asObject(data.epubPos);

  if (replace) {
    write(KEYS.localKnown, inKnown);
    write(KEYS.localUnknown, inUnknown);
    write(KEYS.names, inNames);
    write(KEYS.notNames, inNotNames);
    write(KEYS.knownWords, inAnki);
    write(KEYS.customPhrases, inPhrases);
    write(KEYS.csvQueue, inQueue);
    write(KEYS.epubPos, inPos);
  } else {
    // Marks: union; where the two devices disagree, the backup's mark wins.
    const known = new Set(asArray(read(KEYS.localKnown, [])));
    const unknown = new Set(asArray(read(KEYS.localUnknown, [])));
    for (const w of inKnown) { known.add(w); unknown.delete(w); }
    for (const w of inUnknown) { unknown.add(w); known.delete(w); }
    write(KEYS.localKnown, [...known]);
    write(KEYS.localUnknown, [...unknown]);

    // Names: the same, for "This is a name" / "Not a name".
    const names = new Set(asArray(read(KEYS.names, [])));
    const notNames = new Set(asArray(read(KEYS.notNames, [])));
    for (const w of inNames) { names.add(w); notNames.delete(w); }
    for (const w of inNotNames) { notNames.add(w); names.delete(w); }
    write(KEYS.names, [...names]);
    write(KEYS.notNames, [...notNames]);

    // Anki words: union until this device next syncs with Anki.
    write(KEYS.knownWords, [...new Set([...asArray(read(KEYS.knownWords, [])), ...inAnki])]);

    // Phrases: by text; the backup's reading/definition win.
    const phrases = new Map();
    for (const p of [...asArray(read(KEYS.customPhrases, [])), ...inPhrases]) {
      const item = typeof p === 'string' ? { text: p, reading: '', definition: '' } : p;
      if (!item || typeof item.text !== 'string' || !item.text) continue;
      const prev = phrases.get(item.text);
      phrases.set(item.text, prev && typeof p === 'string' ? prev : item);
    }
    write(KEYS.customPhrases, [...phrases.values()]);

    // Queue: skip cards already queued here (same word and sentence).
    const queue = asArray(read(KEYS.csvQueue, []));
    const seen = new Set(queue.map((q) => `${q.word}\u0000${q.sentence}`));
    for (const q of inQueue) {
      const k = `${q.word}\u0000${q.sentence}`;
      if (!seen.has(k)) { seen.add(k); queue.push(q); }
    }
    write(KEYS.csvQueue, queue);

    // E-book positions: the most recently read one per book.
    const pos = asObject(read(KEYS.epubPos, {}));
    for (const [book, p] of Object.entries(inPos)) {
      if (!p || typeof p !== 'object') continue;
      if (!pos[book] || (Number(p.t) || 0) > (Number(pos[book].t) || 0)) pos[book] = p;
    }
    write(KEYS.epubPos, pos);
  }

  if (settings && data.settings) write(SETTINGS_KEY, mergeSettings(read(SETTINGS_KEY, {}) || {}, data.settings));
}

async function importFile(file, ui) {
  let data;
  try {
    data = parseBackup(JSON.parse(await file.text()));
  } catch (err) {
    app.toast(err instanceof SyntaxError ? 'That file is not valid JSON.' : err.message, 'error');
    return;
  }
  const replace = ui.mode.value === 'replace';
  const withSettings = ui.settings.checked;
  const what = `The backup has ${summarize(data)}.`;
  const how = replace
    ? 'Replace: your marks, phrases, queue and e-book positions here will be overwritten with the backup\'s.'
    : 'Merge: these are added to what this browser already has. Nothing here is removed.';
  const set = withSettings ? ' Settings are taken from the backup too (except this device\'s Anki address, text hooker and sizes).' : '';
  if (!confirm(`${what}\n\n${how}${set}\n\nThe app will reload. Continue?`)) return;
  try {
    applyBackup(data, { replace, settings: withSettings });
  } catch (err) {
    app.toast(`Import failed: ${err.message}`, 'error');
    return;
  }
  try { sessionStorage.setItem(FLASH_KEY, replace ? 'Backup restored.' : 'Backup merged.'); } catch { /* ignore */ }
  location.reload();
}

export function initBackup(appRef, defaultSettings) {
  app = appRef;
  defaults = defaultSettings || {};
  const ui = {
    exportBtn: document.getElementById('backup-export'),
    shareBtn: document.getElementById('backup-share'),
    file: document.getElementById('backup-file'),
    mode: document.getElementById('backup-mode'),
    settings: document.getElementById('backup-settings'),
  };
  if (!ui.exportBtn) return;

  ui.exportBtn.addEventListener('click', () => {
    const f = download();
    app.toast(`Saved ${f.name}.`);
  });

  if (canShareFiles()) {
    ui.shareBtn.hidden = false;
    ui.shareBtn.addEventListener('click', async () => {
      try {
        await navigator.share({ files: [backupFile()], title: 'JP Miner backup' });
      } catch (err) {
        if (err?.name !== 'AbortError') app.toast(`Sharing failed (${err.message}). Use Export instead.`, 'error');
      }
    });
  }

  ui.file.addEventListener('change', () => {
    const file = ui.file.files?.[0];
    ui.file.value = '';
    if (file) importFile(file, ui);
  });

  try {
    const flash = sessionStorage.getItem(FLASH_KEY);
    if (flash) {
      sessionStorage.removeItem(FLASH_KEY);
      setTimeout(() => app.toast(flash), 300);
    }
  } catch { /* ignore */ }
}
