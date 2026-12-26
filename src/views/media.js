// ======================================================
// Library — everything ever suggested, and everything finished.
//
// Two lists over one set of items. An item sits in the Library until it has a
// log entry; "Mark watched" writes one and the item moves to Finished, keeping
// who suggested it and when. A rewatch is another entry, so it is another row
// there. Removing the last entry sends the item back.
// ======================================================

import { routeParams } from '../router.js';
import * as api from '../media/api.js';
import { KINDS, kindOf, split, matches, sortLibrary, sortDone, referral, readItem, readEntry } from '../media/core.js';
import { escapeHTML, showToast, emptyState, openModal, closeModal, withBusy, formatDate, todayISO } from '../utils.js';

const SORTS = {
  library: [['recent', 'Recently suggested'], ['title', 'Title']],
  done:    [['recent', 'Recently finished'], ['rating', 'Highest rated'], ['title', 'Title']],
};
const PAGE = 100;

let items = [];
let tab = 'library';   // library | done
let kind = 'all';
let query = '';
let sort = 'recent';
let shown = PAGE;
let loaded = false;
// A load that resolves after the user has left must not paint a dead DOM.
let loadToken = 0;

const $ = id => document.getElementById(id);

export async function render(container) {
  const params = routeParams();
  if (params.get('tab') === 'done' || params.get('tab') === 'library') tab = params.get('tab');
  query = params.get('query') ?? query;
  shown = PAGE;
  loaded = false;

  container.innerHTML = `
    <div class="page-header">
      <div class="page-header-left">
        <h2>Library</h2>
        <p>Everything suggested to you, and everything you have finished.</p>
      </div>
      <div class="table-actions">
        <button type="button" class="btn-sm btn-ghost" id="md-pick"><i class="fas fa-shuffle" aria-hidden="true"></i> Pick one</button>
        <button type="button" class="btn-sm btn-accent" id="md-add"><i class="fas fa-plus" aria-hidden="true"></i> Add</button>
      </div>
    </div>
    <div class="page-body">
      <div class="table-section">
        <div class="table-toolbar dd-toolbar">
          <div class="table-tabs" role="group" aria-label="List">
            <button type="button" class="table-tab" data-tab="library">Library <span class="mono" id="md-n-library"></span></button>
            <button type="button" class="table-tab" data-tab="done">Finished <span class="mono" id="md-n-done"></span></button>
          </div>
          <div class="dd-search-wrap">
            <label class="sr-only" for="md-search">Search title, creator or who suggested it</label>
            <input type="search" class="form-input dd-search" id="md-search" placeholder="Search title or person" autocomplete="off" />
          </div>
          <div class="dd-controls">
            <label class="sr-only" for="md-kind">Kind</label>
            <select class="form-select dd-select" id="md-kind">
              <option value="all">Everything</option>
              ${KINDS.map(k => `<option value="${k.id}">${k.plural}</option>`).join('')}
            </select>
            <label class="sr-only" for="md-sort">Sort</label>
            <select class="form-select dd-select" id="md-sort"></select>
          </div>
        </div>
        <div id="md-list"><div class="skeleton skeleton--table"></div></div>
      </div>
    </div>`;

  $('md-search').value = query;
  $('md-kind').value = kind;
  $('md-search').addEventListener('input', e => { query = e.target.value; shown = PAGE; paint(); });
  $('md-kind').addEventListener('change', e => { kind = e.target.value; shown = PAGE; paint(); });
  $('md-sort').addEventListener('change', e => { sort = e.target.value; paint(); });
  $('md-add').addEventListener('click', () => itemForm());
  $('md-pick').addEventListener('click', pick);
  container.querySelector('.table-tabs').addEventListener('click', e => {
    const next = e.target.closest('[data-tab]')?.dataset.tab;
    if (next && next !== tab) { tab = next; sort = 'recent'; shown = PAGE; paint(); }
  });
  $('md-list').addEventListener('click', onClick);
  await load();
}

export function unmount() { loadToken++; }

async function load() {
  const token = ++loadToken;
  try {
    const next = await api.listMedia();
    if (token !== loadToken) return;
    items = next;
    loaded = true;
    paint();
  } catch (err) {
    if (token !== loadToken || !$('md-list')) return;
    $('md-list').innerHTML = emptyState({
      icon: 'fa-triangle-exclamation', tone: 'danger', title: 'Could not load the library', hint: err.message,
      action: { id: 'md-retry', label: 'Try again' },
    });
    $('md-retry').addEventListener('click', () => { api.refresh(); load(); });
  }
}

// ── Lists ────────────────────────────────────────────

function visible() {
  const { library, done } = split(items.filter(i => matches(i, { query, kind })));
  return { library: sortLibrary(library, sort), done: sortDone(done, sort) };
}

function paint() {
  if (!$('md-list') || !loaded) return;
  const lists = visible();
  document.querySelectorAll('.table-tab[data-tab]').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
    b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
  });
  $('md-n-library').textContent = lists.library.length;
  $('md-n-done').textContent = lists.done.length;
  $('md-sort').innerHTML = SORTS[tab].map(([id, label]) => `<option value="${id}">${label}</option>`).join('');
  $('md-sort').value = sort;
  $('md-pick').disabled = !lists.library.length;

  const rows = lists[tab];
  if (!rows.length) {
    const filtered = Boolean(query.trim()) || kind !== 'all';
    $('md-list').innerHTML = emptyState({
      icon: 'fa-bookmark',
      title: filtered ? 'Nothing matches' : tab === 'library' ? 'Nothing waiting' : 'Nothing finished yet',
      hint: filtered ? 'Try another word or kind, or look in the other list.'
        : tab === 'library' ? 'Add something someone suggested.' : 'Mark something in the Library as watched or read.',
    });
    return;
  }
  const head = tab === 'library'
    ? ['Title', 'Kind', 'Suggested by', 'Suggested on']
    : ['Title', 'Kind', 'Finished on', 'Rating', 'Where', 'Suggested by'];
  $('md-list').innerHTML = `
    <div class="dd-scroll">
      <table class="dd-table md-table">
        <thead><tr>
          ${head.map((h, i) => `<th scope="col"${i ? '' : ' class="dd-col-name"'}>${h}</th>`).join('')}
          <th scope="col" class="dd-actions"><span class="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>${rows.slice(0, shown).map(tab === 'library' ? libraryRow : doneRow).join('')}</tbody>
      </table>
    </div>
    ${rows.length > shown ? `<div class="md-more"><button type="button" class="btn-sm btn-ghost" data-act="more">Show ${Math.min(PAGE, rows.length - shown)} more</button></div>` : ''}`;
}

const kindBadge = item => `<span class="badge badge-gray"><i class="fas ${kindOf(item.kind).icon}" aria-hidden="true"></i> ${kindOf(item.kind).label}</span>`;
const dash = '<span class="text-muted">—</span>';
const orDash = v => (v === null || v === undefined || v === '' ? dash : escapeHTML(v));

function titleCell(item, notes) {
  const meta = [item.creator, item.year].filter(Boolean).join(' · ');
  return `<td class="dd-col-name"><div class="md-title">${escapeHTML(item.title)}</div>
    ${meta ? `<div class="dd-meta text-muted">${escapeHTML(meta)}</div>` : ''}
    ${notes ? `<div class="dd-meta text-muted md-notes">${escapeHTML(notes)}</div>` : ''}</td>`;
}
const iconBtn = (act, icon, label) => `<button type="button" class="btn-icon" data-act="${act}" title="${escapeHTML(label)}" aria-label="${escapeHTML(label)}"><i class="fas ${icon}" aria-hidden="true"></i></button>`;

function libraryRow(item) {
  const k = kindOf(item.kind);
  return `<tr class="dd-row" data-id="${escapeHTML(item.id)}">
    ${titleCell(item, item.notes)}
    <td>${kindBadge(item)}</td>
    <td>${orDash(referral(item))}</td>
    <td>${orDash(item.suggested_on && formatDate(item.suggested_on))}</td>
    <td class="dd-actions">
      <button type="button" class="btn-sm btn-accent" data-act="finish" aria-label="${escapeHTML(`${k.verb}: ${item.title}`)}"><i class="fas fa-check" aria-hidden="true"></i> ${k.done}</button>
      ${iconBtn('edit', 'fa-pen', `Edit ${item.title}`)}
    </td></tr>`;
}

function doneRow({ item, entry }) {
  return `<tr class="dd-row" data-id="${escapeHTML(item.id)}" data-log="${escapeHTML(entry.id)}">
    ${titleCell(item, entry.notes)}
    <td>${kindBadge(item)}</td>
    <td>${orDash(entry.finished_on && formatDate(entry.finished_on))}</td>
    <td>${entry.rating === undefined ? dash : `<span class="dd-kcal">${escapeHTML(entry.rating)}</span><span class="text-muted">/10</span>`}</td>
    <td>${orDash(entry.place)}${entry.seats ? ` <span class="text-muted">· ${entry.seats} seat${entry.seats === 1 ? '' : 's'}</span>` : ''}</td>
    <td>${orDash(referral(item))}</td>
    <td class="dd-actions">
      ${iconBtn('again', 'fa-rotate-right', `Log ${item.title} again`)}
      ${iconBtn('edit-entry', 'fa-pen', `Edit this entry for ${item.title}`)}
    </td></tr>`;
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  if (btn.dataset.act === 'more') { shown += PAGE; paint(); return; }
  const row = btn.closest('tr');
  const item = items.find(i => i.id === row?.dataset.id);
  if (!item) return;
  switch (btn.dataset.act) {
    case 'finish':
    case 'again':      entryForm(item); break;
    case 'edit':       itemForm(item); break;
    case 'edit-entry': entryForm(item, item.log.find(l => l.id === row.dataset.log)); break;
  }
}

// ── Forms ────────────────────────────────────────────

const field = (name, label, value = '', attrs = 'type="text"') => `
  <div class="form-group">
    <label class="form-label" for="md-f-${name}">${label}</label>
    <input class="form-input" id="md-f-${name}" name="${name}" value="${escapeHTML(value ?? '')}" ${attrs} autocomplete="off" />
  </div>`;
const notesField = value => `
  <div class="form-group">
    <label class="form-label" for="md-f-notes">Notes</label>
    <textarea class="form-input" id="md-f-notes" name="notes" rows="2">${escapeHTML(value ?? '')}</textarea>
  </div>`;
const footer = remove => `
  ${remove ? `<button type="button" class="btn-sm btn-danger" id="md-remove">${remove}</button>` : ''}
  <button type="button" class="btn-cancel" data-close>Cancel</button>
  <button type="submit" form="md-form" class="btn-submit" id="md-save">Save</button>`;

/** Put a saved item in place of the old one and repaint. */
function keep(item) {
  delete item.created;
  items = items.some(i => i.id === item.id) ? items.map(i => (i.id === item.id ? item : i)) : [...items, item];
  paint();
}

/** Wire the open modal: save on submit, and a remove button that asks twice. */
function wire({ read, save, remove }) {
  $('md-form').addEventListener('submit', async e => {
    e.preventDefault();
    let values;
    try { values = read(Object.fromEntries(new FormData(e.target))); } catch (err) { showToast(err.message, 'error'); return; }
    await withBusy($('md-save'), 'Saving…', async () => {
      try { await save(values); } catch (err) { showToast(err.message, 'error'); }
    });
  });
  const btn = $('md-remove');
  btn?.addEventListener('click', async () => {
    if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = 'Click again to confirm'; return; }
    await withBusy(btn, 'Removing…', async () => {
      try { await remove(); } catch (err) { showToast(err.message, 'error'); }
    });
  });
}

function itemForm(item = null) {
  const people = [...new Set(items.map(i => i.suggested_by).filter(Boolean))].sort();
  openModal({
    title: item ? 'Edit' : 'Add to the library',
    body: `<form id="md-form" novalidate>
      ${field('title', 'Title', item?.title)}
      <div class="form-row">
        <div class="form-group">
          <label class="form-label" for="md-f-kind">Kind</label>
          <select class="form-select" id="md-f-kind" name="kind">
            ${KINDS.map(k => `<option value="${k.id}"${k.id === (item?.kind || (kind === 'all' ? 'movie' : kind)) ? ' selected' : ''}>${k.label}</option>`).join('')}
          </select>
        </div>
        ${field('year', 'Year', item?.year, 'type="number" inputmode="numeric"')}
      </div>
      ${field('creator', 'Author, artist or director', item?.creator)}
      <div class="form-row">
        ${field('suggested_by', 'Suggested by', item?.suggested_by, 'type="text" list="md-people"')}
        ${field('suggested_on', 'Suggested on', item ? item.suggested_on : todayISO(), 'type="date"')}
      </div>
      <datalist id="md-people">${people.map(p => `<option value="${escapeHTML(p)}"></option>`).join('')}</datalist>
      ${notesField(item?.notes)}
    </form>`,
    footer: footer(item && 'Delete'),
  });
  wire({
    read: readItem,
    save: async values => {
      const saved = item ? await api.updateItem(item.id, values) : await api.addItem(values);
      const known = !item && !saved.created;
      keep(saved);
      closeModal();
      showToast(item ? 'Saved'
        : !known ? `Added ${saved.title}`
          : saved.log?.length ? `You have already finished ${saved.title}` : `${saved.title} was already in the library`);
    },
    remove: async () => {
      await api.deleteItem(item.id);
      items = items.filter(i => i.id !== item.id);
      closeModal(); paint();
      showToast(`Deleted ${item.title}`);
    },
  });
}

function entryForm(item, entry = null) {
  const places = [...new Set(items.flatMap(i => (i.log || []).map(l => l.place)).filter(Boolean))].sort();
  const seen = item.kind === 'movie' || item.kind === 'other';
  openModal({
    title: `${kindOf(item.kind).done}: ${item.title}`,
    body: `<form id="md-form" novalidate>
      <div class="form-row">
        ${field('finished_on', 'Date', entry ? entry.finished_on : todayISO(), 'type="date"')}
        ${field('rating', 'Rating out of 10', entry?.rating, 'type="number" inputmode="decimal" step="0.5" min="0" max="10"')}
      </div>
      <p class="form-hint">Clear the date if you don't remember it.</p>
      <div class="${seen ? 'form-row' : ''}">
        ${field('place', 'Where', entry?.place, 'type="text" list="md-places"')}
        ${seen ? field('seats', 'Seats', entry?.seats, 'type="number" inputmode="numeric" min="0"') : ''}
      </div>
      <datalist id="md-places">${places.map(p => `<option value="${escapeHTML(p)}"></option>`).join('')}</datalist>
      ${notesField(entry?.notes)}
    </form>`,
    footer: footer(entry && (item.log.length > 1 ? 'Remove entry' : 'Move back to Library')),
  });
  wire({
    read: readEntry,
    save: async values => {
      keep(entry ? await api.updateEntry(entry.id, values) : await api.finishItem(item.id, values));
      closeModal();
      showToast(entry ? 'Saved' : `${item.title} moved to Finished`);
    },
    remove: async () => {
      const saved = await api.removeEntry(entry.id);
      keep(saved);
      closeModal();
      showToast(saved.log?.length ? 'Entry removed' : `${item.title} is back in the Library`);
    },
  });
}

/** Something at random from what the filters leave in the Library. */
function pick() {
  const { library } = visible();
  if (!library.length) return;
  const item = library[Math.floor(Math.random() * library.length)];
  const from = referral(item);
  openModal({
    title: 'How about this?',
    body: `<p class="md-pick-title">${escapeHTML(item.title)}</p>
      <p class="text-muted">${escapeHTML([kindOf(item.kind).label, item.creator, item.year].filter(Boolean).join(' · '))}</p>
      ${from || item.suggested_on ? `<p class="text-muted">Suggested${from ? ` by ${escapeHTML(from)}` : ''}${item.suggested_on ? ` on ${formatDate(item.suggested_on)}` : ''}</p>` : ''}`,
    footer: `<button type="button" class="btn-cancel" data-close>Close</button>
      <button type="button" class="btn-submit" id="md-again"><i class="fas fa-shuffle" aria-hidden="true"></i> Another</button>`,
  });
  $('md-again').addEventListener('click', pick);
}

window.addEventListener('daybook:identity-change', () => { items = []; loaded = false; query = ''; kind = 'all'; tab = 'library'; sort = 'recent'; });
