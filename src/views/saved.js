// ======================================================
// Wishlist & places — things to buy and places to go, mostly read off
// screenshots (ledger/jobs/screenshots.js) or told to Hermes. Two lists over
// one table, to look through and to remove from.
// ======================================================

import { routeParams } from '../router.js';
import * as api from '../saved/api.js';
import { sourceLabel } from '../media/core.js';
import { escapeHTML, showToast, emptyState, openModal, closeModal, withBusy, formatDate, formatMoney, safeHttpUrl } from '../utils.js';

const TABS = {
  product: { label: 'Wishlist', icon: 'fa-bag-shopping', where: 'shop', head: ['Product', 'Price', 'Shop', 'From', 'Saved on'],
             empty: 'Nothing on the wishlist' },
  place:   { label: 'Places', icon: 'fa-location-dot', where: 'area', head: ['Place', 'Area', 'From', 'Saved on'],
             empty: 'No places saved' },
};
const PAGE = 100;

let items = [];
let tab = 'product';
let query = '';
let shown = PAGE;
let loaded = false;
// A load that resolves after the user has left must not paint a dead DOM.
let loadToken = 0;

const $ = id => document.getElementById(id);

export async function render(container) {
  const params = routeParams();
  if (Object.hasOwn(TABS, params.get('tab') ?? '')) tab = params.get('tab');
  query = params.get('query') ?? query;
  shown = PAGE;
  loaded = false;

  container.innerHTML = `
    <div class="page-header">
      <div class="page-header-left">
        <h2>Wishlist & places</h2>
        <p>Things to buy and places to go, saved from your screenshots or by Edith.</p>
      </div>
    </div>
    <div class="page-body">
      <div class="table-section">
        <div class="table-toolbar dd-toolbar">
          <div class="table-tabs" role="group" aria-label="List">
            ${Object.entries(TABS).map(([id, t]) => `<button type="button" class="table-tab" data-tab="${id}">${t.label} <span class="mono" id="sv-n-${id}"></span></button>`).join('')}
          </div>
          <div class="dd-search-wrap">
            <label class="sr-only" for="sv-search">Search name, shop, area or who posted it</label>
            <input type="search" class="form-input dd-search" id="sv-search" placeholder="Search name, shop or area" autocomplete="off" />
          </div>
        </div>
        <div id="sv-list"><div class="skeleton skeleton--table"></div></div>
      </div>
    </div>`;

  $('sv-search').value = query;
  $('sv-search').addEventListener('input', e => { query = e.target.value; shown = PAGE; paint(); });
  container.querySelector('.table-tabs').addEventListener('click', e => {
    const next = e.target.closest('[data-tab]')?.dataset.tab;
    if (next && next !== tab) { tab = next; shown = PAGE; paint(); }
  });
  $('sv-list').addEventListener('click', onClick);
  await load();
}

export function unmount() { loadToken++; }

async function load() {
  const token = ++loadToken;
  try {
    const next = await api.listSaved();
    if (token !== loadToken) return;
    items = next;
    loaded = true;
    paint();
  } catch (err) {
    if (token !== loadToken || !$('sv-list')) return;
    $('sv-list').innerHTML = emptyState({
      icon: 'fa-triangle-exclamation', tone: 'danger', title: 'Could not load this list', hint: err.message,
      action: { id: 'sv-retry', label: 'Try again' },
    });
    $('sv-retry').addEventListener('click', () => { api.refresh(); load(); });
  }
}

const from = item => item.posted_by || sourceLabel(item.source);

function visible(kind) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(i => {
    const text = [i.name, i.shop, i.area, from(i), i.notes].filter(Boolean).join(' ').toLowerCase();
    return i.kind === kind && words.every(w => text.includes(w));
  });
}

function paint() {
  if (!$('sv-list') || !loaded) return;
  document.querySelectorAll('.table-tab[data-tab]').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
    b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
    $(`sv-n-${b.dataset.tab}`).textContent = visible(b.dataset.tab).length;
  });
  const t = TABS[tab];
  const rows = visible(tab);
  if (!rows.length) {
    $('sv-list').innerHTML = emptyState({
      icon: t.icon, title: query.trim() ? 'Nothing matches' : t.empty,
      hint: query.trim() ? 'Try another word, or look in the other list.' : 'Screenshot one, or ask Edith to save it.',
    });
    return;
  }
  $('sv-list').innerHTML = `
    <div class="dd-scroll">
      <table class="dd-table md-table sv-table">
        <thead><tr>
          ${t.head.map((h, i) => `<th scope="col"${i ? '' : ' class="dd-col-name"'}>${h}</th>`).join('')}
          <th scope="col" class="dd-actions"><span class="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>${rows.slice(0, shown).map(row).join('')}</tbody>
      </table>
    </div>
    ${rows.length > shown ? `<div class="md-more"><button type="button" class="btn-sm btn-ghost" data-act="more">Show ${Math.min(PAGE, rows.length - shown)} more</button></div>` : ''}`;
}

const orDash = v => (v === null || v === undefined || v === '' ? '<span class="text-muted">—</span>' : escapeHTML(v));

function row(item) {
  const url = safeHttpUrl(item.url);
  return `<tr class="dd-row" data-id="${escapeHTML(item.id)}">
    <td class="dd-col-name"><div class="md-title">${url
      ? `<a href="${escapeHTML(url)}" target="_blank" rel="noopener noreferrer">${escapeHTML(item.name)}</a>` : escapeHTML(item.name)}</div>
      ${item.notes ? `<div class="dd-meta text-muted md-notes">${escapeHTML(item.notes)}</div>` : ''}</td>
    ${item.kind === 'product' ? `<td>${orDash(item.price === undefined ? null : formatMoney(item.price, 'INR'))}</td>` : ''}
    <td class="sv-where">${orDash(item[TABS[item.kind].where])}</td>
    <td>${orDash(from(item))}</td>
    <td>${orDash(item.saved_on && formatDate(item.saved_on))}</td>
    <td class="dd-actions">
      <button type="button" class="btn-icon" data-act="remove" title="Remove" aria-label="${escapeHTML(`Remove ${item.name}`)}"><i class="fas fa-trash" aria-hidden="true"></i></button>
    </td></tr>`;
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  if (btn.dataset.act === 'more') { shown += PAGE; paint(); return; }
  const item = items.find(i => i.id === btn.closest('tr')?.dataset.id);
  if (item) confirmRemove(item);
}

function confirmRemove(item) {
  openModal({
    title: item.kind === 'product' ? 'Remove from the wishlist?' : 'Remove this place?',
    body: `<p class="md-pick-title">${escapeHTML(item.name)}</p>`,
    footer: `<button type="button" class="btn-cancel" data-close>Cancel</button>
      <button type="button" class="btn-sm btn-danger" id="sv-remove">Remove</button>`,
  });
  $('sv-remove').addEventListener('click', () => withBusy($('sv-remove'), 'Removing…', async () => {
    try {
      await api.deleteSaved(item.id);
      items = items.filter(i => i.id !== item.id);
      closeModal(); paint();
      showToast(`Removed ${item.name}`);
    } catch (err) { showToast(err.message, 'error'); }
  }));
}

window.addEventListener('daybook:identity-change', () => { items = []; loaded = false; query = ''; tab = 'product'; });
