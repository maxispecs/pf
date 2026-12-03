/**
 * The saved page: every item, newest first, grouped by day. Reads the same IndexedDB the service worker writes.
 * Saved text only ever reaches the page through `textContent` and element properties, never as markup, and every
 * link comes from an item that passed `parseItem` (http and https only).
 */
import type { OpenSavedRequest, SavedBroadcast } from './background.ts';
import { groupByDay, timeLabel } from './dates.ts';
import { chipsOf, copyText, matchItem, openUrl, type KindFilter } from './display.ts';
import { buildExport, exportFileName, importItems, parseExport } from './exchange.ts';
import { clip } from './items.ts';
import { mirror } from './mirror.ts';
import { syncEnabled } from './settings.ts';
import { pushAll, syncNow } from './sync.ts';
import { IdbStore } from './store/idb.ts';
import type { Cursor } from './store/types.ts';
import { LIMITS, type LikeyItem } from './types.ts';

const PAGE_SIZE = 60;
const UNDO_MS = 8000;

const store = new IdbStore();
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const listEl = $('list');
const emptyEl = $('empty');
const moreBtn = $<HTMLButtonElement>('more');
const queryEl = $<HTMLInputElement>('query');
const kindEl = $<HTMLSelectElement>('kind');

let query = '';
let kind: KindFilter = 'all';
let cursor: Cursor | undefined;
let loading = false;
let generation = 0; // a reload bumps it so a slower earlier page cannot append to the new list
let lastDay: { key: string; el: HTMLElement } | undefined;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

// ---- toast -----------------------------------------------------------------------------------------------

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, action?: { label: string; run: () => void }): void {
  const box = $('toast');
  const act = $<HTMLButtonElement>('toast-action');
  $('toast-text').textContent = message;
  act.hidden = !action;
  act.onclick = () => {
    box.hidden = true;
    action?.run();
  };
  if (action) act.textContent = action.label;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), action ? UNDO_MS : 3500);
}

// ---- rows ------------------------------------------------------------------------------------------------

function renderItem(item: LikeyItem): HTMLElement {
  const row = el('article', 'item');
  row.dataset.id = item.id;
  row.append(el('div', 'time', timeLabel(item.savedAt)));

  const body = el('div', 'body');
  const titleRow = el('div', 'title-row');
  if (item.favicon) {
    const img = el('img', 'favicon');
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.src = item.favicon;
    img.addEventListener('error', () => img.remove());
    titleRow.append(img);
  }
  const link = el('a', 'title', item.title);
  link.href = openUrl(item);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.title = item.title;
  titleRow.append(link, el('span', `badge ${item.kind}`, item.kind === 'page' ? 'page' : 'selection'));
  body.append(titleRow, el('div', 'site', item.site));

  if (item.selection) {
    const quote = el('blockquote', 'quote');
    if (item.selection.heading) quote.append(el('span', 'under', `under “${item.selection.heading}”`));
    quote.append(document.createTextNode(item.selection.text));
    body.append(quote);
  } else if (item.page?.description) {
    body.append(el('p', 'description', item.page.description));
  }

  const chips = chipsOf(item);
  if (chips.length) {
    const wrap = el('div', 'chips');
    for (const c of chips) wrap.append(el('span', 'chip', c));
    body.append(wrap);
  }

  const noteSlot = el('div', 'note-slot');
  const showNote = () => {
    noteSlot.replaceChildren();
    if (item.note) noteSlot.append(el('p', 'note', item.note));
  };
  showNote();
  body.append(noteSlot);

  const actions = el('div', 'actions');
  const noteBtn = button('', 'link', () => editNote(item, noteSlot, () => {
    showNote();
    labelNote();
  }));
  const labelNote = () => (noteBtn.textContent = item.note ? 'Edit note' : 'Add note');
  labelNote();
  actions.append(
    button('Copy', 'link', () => {
      void navigator.clipboard.writeText(copyText(item)).then(
        () => toast('Copied'),
        () => toast('Could not copy'),
      );
    }),
    noteBtn,
  );
  if (item.kind === 'selection') {
    const page = el('a', 'link', 'Open page');
    page.href = item.sourceUrl;
    page.target = '_blank';
    page.rel = 'noopener noreferrer';
    actions.append(page);
  }
  actions.append(button('Delete', 'link danger', () => void remove(item, row)));
  body.append(actions);
  row.append(body);
  return row;
}

function editNote(item: LikeyItem, slot: HTMLElement, restore: () => void): void {
  const box = el('div', 'note-edit');
  const area = el('textarea');
  area.value = item.note ?? '';
  area.maxLength = LIMITS.note;
  area.placeholder = 'Why you saved this';
  const row = el('div', 'actions');
  row.append(
    button('Save', '', () => {
      const note = clip(area.value, LIMITS.note);
      const next: LikeyItem = { ...item };
      if (note) next.note = note;
      else delete next.note;
      void store.put(next).then(() => {
        void mirror((remote) => remote.put(next, false), 'Note');
        if (note) item.note = note;
        else delete item.note;
        restore();
      });
    }),
    button('Cancel', 'secondary', restore),
  );
  box.append(area, row);
  slot.replaceChildren(box);
  area.focus();
}

async function remove(item: LikeyItem, row: HTMLElement): Promise<void> {
  await store.delete(item.id);
  void mirror((remote) => remote.delete(item), 'Delete');
  row.remove();
  pruneEmptyDays();
  void refreshCount();
  toast('Deleted', {
    label: 'Undo',
    run: () =>
      void store.put(item).then(() => {
        void mirror((remote) => remote.put(item, false), 'Undo');
        reload();
      }),
  });
}

function pruneEmptyDays(): void {
  for (const day of Array.from(listEl.querySelectorAll('.day-group'))) {
    if (!day.querySelector('.item')) day.remove();
  }
  if (lastDay && !lastDay.el.isConnected) lastDay = undefined;
  syncEmpty();
}

// ---- list ------------------------------------------------------------------------------------------------

function appendItems(items: LikeyItem[]): void {
  const now = Date.now();
  for (const group of groupByDay(items, now)) {
    let section: HTMLElement;
    if (lastDay && lastDay.key === group.key) section = lastDay.el;
    else {
      section = el('section', 'day-group');
      section.append(el('h2', 'day', group.label));
      listEl.append(section);
      lastDay = { key: group.key, el: section };
    }
    for (const item of group.items) section.append(renderItem(item));
  }
}

function syncEmpty(): void {
  const any = listEl.querySelector('.item') !== null;
  emptyEl.hidden = any || loading;
  if (!any) {
    emptyEl.textContent = query || kind !== 'all' ? 'Nothing matches.' : 'Nothing saved yet. Use the Likey button, or select text and right-click, to save something.';
  }
}

async function loadMore(): Promise<void> {
  if (loading) return;
  loading = true;
  moreBtn.disabled = true;
  const mine = generation;
  try {
    const result = await store.list({ limit: PAGE_SIZE, after: cursor, match: (i) => matchItem(i, query, kind) });
    if (mine !== generation) return;
    appendItems(result.items);
    cursor = result.next;
    moreBtn.hidden = !result.next;
  } finally {
    if (mine === generation) {
      loading = false;
      moreBtn.disabled = false;
      syncEmpty();
    }
  }
}

function reload(): void {
  generation++;
  loading = false;
  cursor = undefined;
  lastDay = undefined;
  listEl.replaceChildren();
  moreBtn.hidden = true;
  void loadMore();
  void refreshCount();
}

async function refreshCount(): Promise<void> {
  const n = await store.count();
  $('count').textContent = n ? `${n} ${n === 1 ? 'item' : 'items'}` : '';
}

// ---- wiring ----------------------------------------------------------------------------------------------

let typing: ReturnType<typeof setTimeout> | undefined;
queryEl.addEventListener('input', () => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    query = queryEl.value;
    reload();
  }, 150);
});
kindEl.addEventListener('change', () => {
  kind = kindEl.value as KindFilter;
  reload();
});
moreBtn.addEventListener('click', () => void loadMore());
new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting) && cursor) void loadMore();
}).observe($('sentinel'));

$('export').addEventListener('click', () => {
  void store.all().then((items) => {
    const now = Date.now();
    const blob = new Blob([JSON.stringify(buildExport(items, now), null, 2) + '\n'], { type: 'application/json' });
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = exportFileName(now);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    toast(`Exported ${items.length} ${items.length === 1 ? 'item' : 'items'}`);
  });
});

const importFile = $<HTMLInputElement>('import-file');
$('import').addEventListener('click', () => importFile.click());
importFile.addEventListener('change', () => {
  const file = importFile.files?.[0];
  importFile.value = '';
  if (!file) return;
  void file
    .text()
    .then(async (text) => {
      const { items, skipped } = parseExport(text);
      const { added, existing } = await importItems(store, items);
      toast(`Imported ${added}${existing ? `, ${existing} already here` : ''}${skipped ? `, ${skipped} skipped` : ''}`);
      void mirror((remote) => pushAll(store, remote), 'Import');
      reload();
    })
    .catch((e: unknown) => toast(`Could not import: ${e instanceof Error ? e.message : String(e)}`));
});

// a save elsewhere (popup, shortcut, menu) shows up without a refresh
chrome.runtime.onMessage.addListener((message: SavedBroadcast) => {
  if (message?.type === 'item-saved') reload();
});

reload();

// with "Save to pf" on, catch up with pf when the page opens: other profiles' saves arrive, this one's go over
$('settings').addEventListener('click', () => {
  void (chrome.runtime.sendMessage({ type: 'open-settings' } satisfies OpenSavedRequest) as Promise<{ ok: boolean; message?: string } | undefined>).then(
    (reply) => {
      if (reply && !reply.ok) toast(`Could not open settings: ${reply.message ?? 'unknown error'}`);
    },
    (e: unknown) => toast(`Could not open settings: ${e instanceof Error ? e.message : String(e)}`),
  );
});
void (async () => {
  if (!(await syncEnabled().catch(() => false))) return;
  await mirror(async (remote) => {
    const { pulled } = await syncNow(store, remote);
    if (pulled) {
      reload();
      toast(`${pulled} ${pulled === 1 ? 'item' : 'items'} from your other browser profiles`);
    }
  }, 'Sync');
})();
