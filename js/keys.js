/**
 * Configurable keyboard shortcuts. Each action has a default key; the user can
 * change or clear it in Settings → Keyboard shortcuts. Modules register a
 * handler per action; a handler returns true when it did something, so a key
 * whose action doesn't apply right now (e.g. "Send to Anki" with no popup)
 * still reaches the page.
 *
 * Bindings are stored as "Ctrl+Alt+Shift+Meta+<KeyboardEvent.code>", so they
 * work the same on every keyboard layout and with Alt on macOS.
 */

export const ACTIONS = [
  { id: 'send', group: 'Popup', label: 'Send to Anki', def: 'KeyS' },
  { id: 'queue', group: 'Popup', label: 'Queue CSV', def: 'KeyQ' },
  { id: 'known', group: 'Popup', label: 'Mark known / Make unknown', def: 'KeyK' },
  { id: 'name', group: 'Popup', label: 'This is a name / Not a name', def: 'KeyN' },
  { id: 'edit', group: 'Popup', label: 'Edit the sentence', def: 'KeyE' },
  { id: 'allSenses', group: 'Popup', label: 'Tick all senses', def: 'KeyA' },
  { id: 'nextEntry', group: 'Popup', label: 'Next dictionary entry', def: 'BracketRight' },
  { id: 'prevEntry', group: 'Popup', label: 'Previous dictionary entry', def: 'BracketLeft' },
  { id: 'close', group: 'Popup', label: 'Close popup (Esc always works)', def: '' },
  { id: 'focus', group: 'E-books', label: 'Full screen on / off', def: 'KeyF' },
  { id: 'nextPage', group: 'E-books', label: 'Next page (besides the arrow keys)', def: '' },
  { id: 'prevPage', group: 'E-books', label: 'Previous page (besides the arrow keys)', def: '' },
  { id: 'tabVn', group: 'App', label: 'Go to VN Reader', def: 'Alt+Digit1' },
  { id: 'tabPdf', group: 'App', label: 'Go to E-books', def: 'Alt+Digit2' },
  { id: 'tabTriage', group: 'App', label: 'Go to Triage & Backlog', def: 'Alt+Digit3' },
  { id: 'settings', group: 'App', label: 'Open / close settings', def: 'Comma' },
];

const MODIFIERS = ['Ctrl', 'Alt', 'Shift', 'Meta'];
const MODIFIER_CODES = /^(Control|Shift|Alt|Meta|OS)(Left|Right)?$|^(CapsLock|Fn|FnLock)$/;
const KEY_NAMES = {
  Space: 'Space', Enter: 'Enter', NumpadEnter: 'Enter', Escape: 'Esc', Backspace: 'Backspace', Tab: 'Tab', Delete: 'Del',
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', PageUp: 'PgUp', PageDown: 'PgDn', Home: 'Home', End: 'End',
  Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Minus: '-', Equal: '=', Backquote: '`',
};

let app = null;
const handlers = new Map();
let recording = null;

/** The combo string for a key event, or '' for a lone modifier. */
export function comboOf(e) {
  if (!e.code || MODIFIER_CODES.test(e.code)) return '';
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Meta');
  return [...mods, e.code].join('+');
}

/** Human-readable form: "Alt+Digit2" → "Alt+2". */
export function comboLabel(combo) {
  if (!combo) return '';
  return combo.split('+').map((part) => {
    if (MODIFIERS.includes(part)) return part === 'Meta' ? (/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Win') : part;
    if (KEY_NAMES[part]) return KEY_NAMES[part];
    const m = part.match(/^(?:Key|Digit|Numpad)(.+)$/);
    return m ? m[1] : part;
  }).join('+');
}

export function bindingOf(id) {
  const custom = app && app.settings.keybinds;
  if (custom && typeof custom === 'object' && id in custom) return custom[id] || '';
  return ACTIONS.find((a) => a.id === id)?.def || '';
}

/** Register what an action does; return true from fn when it handled the key. */
export function onShortcut(id, fn) {
  handlers.set(id, fn);
}

/** " (S)" for button titles, or '' when the action has no key. */
export function shortcutHint(id) {
  const c = bindingOf(id);
  return c ? ` (${comboLabel(c)})` : '';
}

function isEditable(node) {
  if (!node || node === document.body) return false;
  return node.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName);
}

function setBinding(id, combo) {
  const binds = { ...(app.settings.keybinds || {}) };
  // A key can only do one thing: take it away from any other action.
  let moved = null;
  if (combo) {
    for (const a of ACTIONS) {
      if (a.id !== id && bindingOf(a.id) === combo) { binds[a.id] = ''; moved = a; }
    }
  }
  binds[id] = combo;
  // Drop entries equal to the default so new defaults still apply later.
  for (const a of ACTIONS) if (binds[a.id] === a.def) delete binds[a.id];
  app.settings.keybinds = binds;
  app.saveSettings();
  renderList();
  if (moved) app.toast(`${comboLabel(combo)} was used for "${moved.label}"; that action now has no key.`);
}

/* ---- Settings list ---- */

let listEl = null;

function renderList() {
  if (!listEl) return;
  listEl.textContent = '';
  let group = '';
  for (const a of ACTIONS) {
    if (a.group !== group) {
      group = a.group;
      const h = document.createElement('li');
      h.className = 'keybind-group';
      h.textContent = group;
      listEl.appendChild(h);
    }
    const combo = bindingOf(a.id);
    const li = document.createElement('li');
    li.className = 'keybind-row';
    const label = document.createElement('span');
    label.className = 'keybind-label';
    label.textContent = a.label;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn keybind-key';
    btn.dataset.action = a.id;
    btn.textContent = recording === a.id ? 'Press a key…' : (combo ? comboLabel(combo) : '—');
    btn.title = recording === a.id ? 'Press the new key (Esc cancels, Backspace removes the key)' : 'Click, then press the new key';
    if (recording === a.id) btn.classList.add('recording');
    btn.addEventListener('click', () => {
      recording = recording === a.id ? null : a.id;
      renderList();
      if (recording) listEl.querySelector(`[data-action="${a.id}"]`)?.focus();
    });
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'icon-btn keybind-clear';
    clear.textContent = '✕';
    clear.title = 'No key for this action';
    clear.setAttribute('aria-label', `Remove the key for ${a.label}`);
    clear.disabled = !combo;
    clear.addEventListener('click', () => { recording = null; setBinding(a.id, ''); });
    li.append(label, btn, clear);
    listEl.appendChild(li);
  }
}

function onKeyDown(e) {
  if (recording) {
    if (MODIFIER_CODES.test(e.code)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const id = recording;
    recording = null;
    if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) { renderList(); return; }
    if ((e.code === 'Backspace' || e.code === 'Delete') && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) { setBinding(id, ''); return; }
    setBinding(id, comboOf(e));
    return;
  }
  if (e.isComposing || e.defaultPrevented || isEditable(e.target) || isEditable(document.activeElement)) return;
  const combo = comboOf(e);
  if (!combo) return;
  for (const a of ACTIONS) {
    if (bindingOf(a.id) !== combo) continue;
    const fn = handlers.get(a.id);
    if (fn && fn(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
}

export function initKeys(appCtx) {
  app = appCtx;
  listEl = document.getElementById('keybind-list');
  renderList();
  document.getElementById('keybind-reset')?.addEventListener('click', () => {
    recording = null;
    app.settings.keybinds = {};
    app.saveSettings();
    renderList();
    app.toast('Keyboard shortcuts reset to the defaults.');
  });
  // Capture phase, so recording a key in Settings wins over every other handler.
  document.addEventListener('keydown', onKeyDown, true);
  // Leaving the settings drawer stops recording.
  document.addEventListener('pointerdown', (e) => {
    if (recording && !e.target.closest('.keybind-key')) { recording = null; renderList(); }
  }, true);
}
