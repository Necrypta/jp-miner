// js/triage.js
// Triage & Backlog view: post-session cleanup of today's cards, the smart 1T
// backlog unsuspender, and the offline CSV queue list.

import { loadTokenizer, prepareTexts, analyzeSentence, createTokenElement, normalizeHeadwords, stripHtml } from './tokenizer.js';
import {
  isConnected, connect, getMapping, getFieldValue, getTodayNotes, updateNoteFields, deleteNotes,
  findSuspendedCards, cardsInfo, unsuspend, forgetKnown,
  getQueue, removeQueued, clearQueue, downloadCsv,
} from './anki.js';
import { attachLookup } from './dictionary.js';

const WORD_PRIORITY = ['front', 'expression', 'word', 'vocab', 'vocabkanji', 'term', 'japanese', 'kanji'];
const SENT_PRIORITY = ['sentence', 'context', 'example', 'sentencejp', 'sentencekanji'];

let app = null;
const ui = {};
let backlogRows = [];

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'value') node.value = v;
    else if (k in node && typeof v !== 'string') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) if (c != null) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  return node;
}

async function ensureConnected() {
  if (isConnected()) return true;
  return connect({ sync: false });
}

function plain(value) {
  return stripHtml(value).replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------------ */
/* Post-session cleanup                                                      */
/* ------------------------------------------------------------------------ */

function renderTodayRow(note, map) {
  const fields = note.fields || {};
  const wordRaw = getFieldValue(fields, map.word, WORD_PRIORITY, 0);
  const word = plain(wordRaw);
  const defName = map.def && fields[map.def] ? map.def : '';
  const sentName = map.sent && fields[map.sent] ? map.sent : '';
  const defArea = defName ? el('textarea', { value: fields[defName].value, rows: 3, lang: 'ja' }) : null;
  const sentArea = sentName ? el('textarea', { value: fields[sentName].value, rows: 2, lang: 'ja' }) : null;
  const status = el('span', { class: 'muted small' });

  const saveBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: 'Save',
    disabled: !defArea && !sentArea,
    onclick: async () => {
      const update = {};
      if (defArea) update[defName] = defArea.value;
      if (sentArea) update[sentName] = sentArea.value;
      saveBtn.disabled = true;
      try {
        await updateNoteFields(note.noteId, update);
        status.textContent = 'Saved ✓';
        app.toast(`Updated 「${word}」.`, 'success');
      } catch (err) {
        status.textContent = '';
        app.toast(`${err.message} (close the note in Anki's browser and retry)`, 'error');
      } finally {
        saveBtn.disabled = false;
      }
    },
  });
  const row = el('div', { class: 'card-row' });
  const delBtn = el('button', {
    type: 'button',
    class: 'btn btn-danger',
    text: 'Delete',
    onclick: async () => {
      if (!confirm(`Delete the note 「${word}」 from Anki?`)) return;
      delBtn.disabled = true;
      try {
        await deleteNotes([note.noteId]);
        forgetKnown(...normalizeHeadwords(wordRaw));
        row.remove();
        app.toast(`Deleted 「${word}」.`, 'success');
        if (!ui.todayList.children.length) ui.todayStatus.textContent = 'No cards left from today.';
      } catch (err) {
        delBtn.disabled = false;
        app.toast(err.message, 'error');
      }
    },
  });
  const unknownFieldsNote = !defArea && !sentArea ? el('p', { class: 'muted small', text: 'Map the Definition and Sentence fields in Settings to edit them here.' }) : null;
  row.append(
    el('div', { class: 'row-head' }, [
      el('div', {}, [el('span', { class: 'word', lang: 'ja', text: word || '(empty)' }), el('span', { class: 'tag', text: note.modelName })]),
      el('div', { class: 'btn-row' }, [status, saveBtn, delBtn]),
    ]),
    defArea ? el('label', {}, [`${defName}`, defArea]) : null,
    sentArea ? el('label', {}, [`${sentName}`, sentArea]) : null,
    unknownFieldsNote,
  );
  return row;
}

async function loadToday() {
  ui.todayRefresh.disabled = true;
  ui.todayStatus.textContent = 'Fetching today\'s cards…';
  ui.todayList.textContent = '';
  try {
    if (!(await ensureConnected())) { ui.todayStatus.textContent = 'AnkiConnect is not reachable.'; return; }
    const map = getMapping();
    const notes = await getTodayNotes();
    notes.sort((a, b) => b.noteId - a.noteId);
    ui.todayStatus.textContent = notes.length
      ? `${notes.length} note(s) added today${map.deck ? ` in "${map.deck}"` : ''}.`
      : `No notes added today${map.deck ? ` in "${map.deck}"` : ''}.`;
    for (const n of notes) ui.todayList.appendChild(renderTodayRow(n, map));
  } catch (err) {
    ui.todayStatus.textContent = err.message;
    app.toast(err.message, 'error');
  } finally {
    ui.todayRefresh.disabled = false;
  }
}

/* ------------------------------------------------------------------------ */
/* Smart 1T backlog                                                          */
/* ------------------------------------------------------------------------ */

function renderAnalyzedSentence(analysis) {
  const box = el('div', { class: 'sentence-preview', lang: 'ja' });
  const sEl = el('span', { class: analysis.is1T ? 'sentence sent-1t' : 'sentence' });
  sEl.dataset.sentence = analysis.text;
  let cursor = 0;
  for (const tok of analysis.tokens) {
    if (tok.start > cursor) sEl.appendChild(document.createTextNode(analysis.text.slice(cursor, tok.start)));
    sEl.appendChild(tok.clickable ? createTokenElement(tok, tok.surface, analysis) : document.createTextNode(tok.surface));
    cursor = tok.end;
  }
  if (cursor < analysis.text.length) sEl.appendChild(document.createTextNode(analysis.text.slice(cursor)));
  box.appendChild(sEl);
  return box;
}

function renderBacklogRow(item) {
  const row = el('div', { class: 'card-row' });
  const btn = el('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: 'Unsuspend',
    onclick: async () => {
      btn.disabled = true;
      try {
        await unsuspend(item.cardIds);
        row.remove();
        backlogRows = backlogRows.filter((r) => r !== item);
        ui.unsuspendAll.disabled = !backlogRows.length;
        app.toast(`Unsuspended 「${item.word}」.`, 'success');
      } catch (err) {
        btn.disabled = false;
        app.toast(err.message, 'error');
      }
    },
  });
  const targetMatches = item.analysis.unknownLemmas.some((l) => item.forms.includes(l));
  row.append(
    el('div', { class: 'row-head' }, [
      el('div', {}, [
        el('span', { class: 'word', lang: 'ja', text: item.word }),
        ' ',
        targetMatches
          ? el('span', { class: 'tag good', text: 'only unknown = target' })
          : el('span', { class: 'tag', text: `unknown: ${item.analysis.unknownLemmas.join('、')}` }),
      ]),
      btn,
    ]),
    renderAnalyzedSentence(item.analysis),
  );
  item.row = row;
  return row;
}

function setProgress(fraction) {
  ui.progressBar.style.width = `${Math.round(fraction * 100)}%`;
  ui.progress.hidden = fraction >= 1;
}

async function scanBacklog() {
  ui.scan.disabled = true;
  ui.unsuspendAll.disabled = true;
  ui.backlogList.textContent = '';
  backlogRows = [];
  try {
    if (!(await ensureConnected())) { ui.backlogStatus.textContent = 'AnkiConnect is not reachable.'; return; }
    ui.backlogStatus.textContent = 'Loading tokenizer…';
    await loadTokenizer();
    const map = getMapping();
    ui.backlogStatus.textContent = 'Finding suspended cards…';
    const cardIds = await findSuspendedCards();
    if (!cardIds.length) { ui.backlogStatus.textContent = `No suspended cards in "${map.deck}".`; return; }

    // Group cards by note so each note is evaluated once.
    const byNote = new Map();
    setProgress(0);
    const batches = [];
    for (let i = 0; i < cardIds.length; i += 200) batches.push(cardIds.slice(i, i + 200));
    let processed = 0;
    for (const batch of batches) {
      const infos = await cardsInfo(batch);
      for (const c of infos) {
        if (!c || !c.fields) continue;
        let entry = byNote.get(c.note);
        if (!entry) {
          const wordRaw = getFieldValue(c.fields, map.word, WORD_PRIORITY, 0);
          const sentRaw = getFieldValue(c.fields, map.sent, SENT_PRIORITY, -1);
          entry = { noteId: c.note, cardIds: [], wordRaw, sentence: plain(sentRaw), due: c.due };
          byNote.set(c.note, entry);
        }
        entry.cardIds.push(c.cardId);
      }
      processed += batch.length;
      setProgress(processed / cardIds.length);
      ui.backlogStatus.textContent = `Reading cards… ${processed} / ${cardIds.length}`;
    }

    const withSentence = [...byNote.values()].filter((e) => e.sentence);
    const noSentence = byNote.size - withSentence.length;
    // Tokenize in the background worker in chunks, then analyze each chunk.
    const CHUNK = 500;
    for (let i = 0; i < withSentence.length; i += CHUNK) {
      const part = withSentence.slice(i, i + CHUNK);
      ui.backlogStatus.textContent = `Analyzing sentences… ${i} / ${withSentence.length}`;
      await prepareTexts(part.map((e) => e.sentence), { whole: true });
      for (const entry of part) {
        const forms = normalizeHeadwords(entry.wordRaw);
        const exclude = new Set(forms);
        const analysis = analyzeSentence(entry.sentence, app.knownWords, { exclude });
        if (analysis.is1T) {
          backlogRows.push({ ...entry, word: forms[0] || plain(entry.wordRaw), forms, analysis });
        }
      }
      await new Promise((r) => setTimeout(r, 0)); // keep the UI responsive
    }
    // Rows whose only unknown is the card's own word first.
    backlogRows.sort((a, b) => {
      const am = a.analysis.unknownLemmas.some((l) => a.forms.includes(l)) ? 0 : 1;
      const bm = b.analysis.unknownLemmas.some((l) => b.forms.includes(l)) ? 0 : 1;
      return am - bm || a.noteId - b.noteId;
    });
    for (const item of backlogRows) ui.backlogList.appendChild(renderBacklogRow(item));
    ui.backlogStatus.textContent = `${backlogRows.length} of ${byNote.size} suspended note(s) are now 1T`
      + `${noSentence ? ` · ${noSentence} without a sentence` : ''}${map.sent ? '' : ' · (map the Context Sentence Field in Settings for best results)'}.`;
    ui.unsuspendAll.disabled = !backlogRows.length;
  } catch (err) {
    ui.backlogStatus.textContent = err.message;
    app.toast(err.message, 'error');
  } finally {
    setProgress(1);
    ui.scan.disabled = false;
  }
}

async function unsuspendAllShown() {
  if (!backlogRows.length) return;
  if (!confirm(`Unsuspend ${backlogRows.length} note(s)?`)) return;
  ui.unsuspendAll.disabled = true;
  try {
    const ids = backlogRows.flatMap((r) => r.cardIds);
    await unsuspend(ids);
    for (const r of backlogRows) r.row?.remove();
    app.toast(`Unsuspended ${backlogRows.length} note(s).`, 'success');
    backlogRows = [];
  } catch (err) {
    app.toast(err.message, 'error');
    ui.unsuspendAll.disabled = false;
  }
}

/* ------------------------------------------------------------------------ */
/* CSV queue list                                                            */
/* ------------------------------------------------------------------------ */

function renderQueue() {
  const q = getQueue();
  ui.csvCount.textContent = `(${q.length})`;
  ui.csvList.textContent = '';
  if (!q.length) {
    ui.csvList.appendChild(el('p', { class: 'muted small', text: 'Queue is empty. Use "Queue CSV" in the dictionary popup.' }));
    return;
  }
  for (const item of q.slice().reverse()) {
    ui.csvList.appendChild(el('div', { class: 'card-row' }, [
      el('div', { class: 'row-head' }, [
        el('div', {}, [
          el('span', { class: 'word', lang: 'ja', text: item.word }),
          item.reading && item.reading !== item.word ? el('span', { class: 'reading', lang: 'ja', text: item.reading }) : null,
        ]),
        el('div', { class: 'btn-row' }, [
          el('span', { class: 'muted small', text: item.date }),
          el('button', { type: 'button', class: 'btn btn-ghost', text: 'Remove', onclick: () => removeQueued(item.id) }),
        ]),
      ]),
      el('div', { class: 'def-preview', text: plain(item.definition) }),
      el('div', { class: 'sentence-preview', lang: 'ja', text: plain(item.sentence) }),
    ]));
  }
}

/* ------------------------------------------------------------------------ */
/* Init                                                                      */
/* ------------------------------------------------------------------------ */

export function initTriage(appCtx) {
  app = appCtx;
  const $ = (id) => document.getElementById(id);
  Object.assign(ui, {
    todayRefresh: $('triage-today-refresh'),
    todayStatus: $('triage-today-status'),
    todayList: $('triage-today-list'),
    scan: $('triage-backlog-scan'),
    unsuspendAll: $('triage-unsuspend-all'),
    backlogStatus: $('triage-backlog-status'),
    backlogList: $('triage-backlog-list'),
    csvCount: $('csv-count'),
    csvList: $('csv-queue-list'),
    csvDownload: $('csv-download'),
    csvClear: $('csv-clear'),
  });
  ui.progress = el('div', { class: 'progress', hidden: true }, [ui.progressBar = el('div')]);
  ui.backlogStatus.after(ui.progress);

  attachLookup(ui.backlogList);

  ui.todayRefresh.addEventListener('click', loadToday);
  ui.scan.addEventListener('click', scanBacklog);
  ui.unsuspendAll.addEventListener('click', unsuspendAllShown);
  ui.csvDownload.addEventListener('click', () => {
    try {
      const n = downloadCsv();
      app.toast(`Downloaded ${n} queued card(s). Import the file in AnkiDroid/AnkiMobile/Anki.`, 'success');
    } catch (err) {
      app.toast(err.message, 'error');
    }
  });
  ui.csvClear.addEventListener('click', () => {
    if (!getQueue().length) return;
    if (confirm('Clear the CSV queue? Download it first if you have not imported it yet.')) clearQueue();
  });

  app.on('queue-changed', renderQueue);
  app.on('mode-changed', (mode) => {
    if (mode === 'triage') renderQueue();
  });
  renderQueue();
}
