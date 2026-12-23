import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { palette, stripAnsi } from '@pulpfixer/kit/ui/palette';
import type { CatalogItem } from '@pulpfixer/kit/run-catalog';
import { parseInput } from '@pulpfixer/kit/ui/screen';
import { browseCommand, itemsDocument } from '../src/browse/index.js';
import { loadSources, parseLibrary, type Capture } from '../src/browse/load.js';
import {
  buildArgv,
  buildItems,
  buildRows,
  catalogKey,
  commandLine,
  defaultOptions,
  filterItems,
  missingParams,
  newState,
  selected,
  setQuery,
  shellWord,
  view,
  type BrowseSources,
  type CatalogResult,
} from '../src/browse/model.js';
import { browseOnce, runBrowser, type BrowseDeps } from '../src/browse/screen.js';
import { actionForInput, applyAction, renderBrowser, type BrowseAction } from '../src/browse/view.js';
import { ctx } from './helpers.js';

const plain = palette({ isTTY: false } as never);

const item = (name: string, o: Partial<CatalogItem> = {}): CatalogItem => ({ name, summary: `${name} summary`, usage: `pf x ${name}`, params: [], writes: true, ...o });
const pipes = (...items: CatalogItem[]): CatalogResult => ({ ok: true, kind: 'pipes', items });
const queries = (...items: CatalogItem[]): CatalogResult => ({ ok: true, kind: 'queries', items });

function sources(): BrowseSources {
  return {
    here: { root: '/dev/billing', pkg: 'billing', commands: [{ name: 'lint', summary: 'check it' }] },
    library: {
      scratches: [
        { name: 'cleanup', scope: 'global', kind: 'script', summary: 'tidy up', dir: '/h/actions/cleanup', entry: '/h/actions/cleanup/run.sh' },
        { name: 'nightly', scope: 'repo', kind: 'script', summary: 'nightly job', dir: '/dev/billing/.pf/actions/nightly', entry: null },
        { name: 'bundle', scope: 'global', kind: 'pipes', summary: 'a bundle', dir: '/h/actions/bundle', entry: '/h/actions/bundle/index.mjs' },
        { name: 'odd', scope: 'global', kind: 'queries', summary: 'unreadable bundle', dir: '/h/actions/odd', entry: null },
      ],
      repos: [
        { name: 'billing', dir: '/dev/billing', current: true, kind: 'pipes', package: 'billing', commands: [] },
        { name: 'pipe-orders', dir: '/dev/pipe-orders', current: false, kind: 'pipes', package: 'orders', commands: [{ name: 'hi', summary: 'say hi' }] },
      ],
      imported: [
        { name: 'query-rev', package: '@pulpfixer/query-rev', version: '1.0.0', kind: 'queries', dir: '/h/plugins/rev', loaded: true, error: null },
        { name: 'pipe-bad', package: '@pulpfixer/pipe-bad', version: '0.1.0', kind: 'pipes', dir: '/h/plugins/bad', loaded: false, error: 'cannot load' },
        { name: 'jira', package: '@pf-plugins/jira', version: '2.0.0', kind: 'plugin', dir: '/h/plugins/jira', loaded: true, error: null },
      ],
    },
    catalogs: new Map<string, CatalogResult>([
      [catalogKey('/dev/billing', 'billing'), pipes(item('copy', { params: [{ name: 'from', flag: '--from', type: 'string', required: true, help: null, default: null, choices: null }, { name: 'limit', flag: '--limit', type: 'number', required: false, help: null, default: 10, choices: null }] }), item('check', { writes: false }))],
      [catalogKey(null, 'bundle'), pipes(item('sync'))],
      [catalogKey(null, 'odd'), { ok: false, error: 'could not read its list' }],
      [catalogKey('/dev/pipe-orders', 'orders'), pipes(item('load'))],
      [catalogKey(null, 'rev'), queries(item('top', { writes: false }), item('reset', { writes: true }))],
    ]),
  };
}

// ---- model ----

test('buildItems: groups in order, the current repo is not listed twice, broken things are dimmed', () => {
  const items = buildItems(sources());
  assert.deepEqual(
    items.map((i) => [i.group, i.title]),
    [
      ['here', 'billing copy'],
      ['here', 'billing check'],
      ['here', 'lint'],
      ['scratch-repo', 'nightly'],
      ['scratch-global', 'cleanup'],
      ['scratch-global', 'bundle sync'],
      ['scratch-global', 'odd'],
      ['repos', 'orders load'],
      ['repos', 'hi'],
      ['imported', 'rev top'],
      ['imported', 'rev reset'],
      ['imported', 'bad'],
    ],
  );
  const by = (t: string) => items.find((i) => i.title === t)!;
  assert.equal(by('odd').broken, null, 'an unlisted bundle still runs: pf asks to trust it, then shows its menu');
  assert.match(by('odd').summary, /run it once to trust it/);
  assert.equal(by('bad').broken, 'cannot load');
  assert.equal(by('billing copy').cwd, '/dev/billing');
  assert.equal(by('cleanup').file, '/h/actions/cleanup/run.sh');
  assert.equal(by('bundle sync').file, '/h/actions/bundle/index.mjs');
  assert.deepEqual(by('rev top').can, ['plain'], 'a query that only reads has nothing to dry-run');
  assert.deepEqual(by('rev reset').can, ['dry', 'yes', 'plain']);
  assert.deepEqual(by('billing copy').can, ['dry', 'yes', 'plain', 'batch']);
  assert.deepEqual(by('cleanup').can, ['dry', 'plain']);
  assert.deepEqual(by('lint').can, []);
  assert.equal(new Set(items.map((i) => i.id)).size, items.length, 'ids are unique');
  assert.ok(!items.some((i) => i.title === 'jira'), 'a plugin is not something to run here');
});

test('filterItems matches every word in the title, summary, source or group', () => {
  const items = buildItems(sources());
  assert.deepEqual(filterItems(items, 'copy').map((i) => i.title), ['billing copy']);
  assert.deepEqual(filterItems(items, 'global tidy').map((i) => i.title), ['cleanup']);
  assert.deepEqual(filterItems(items, 'imported rev').map((i) => i.title), ['rev top', 'rev reset']);
  assert.deepEqual(filterItems(items, 'nope'), []);
  assert.equal(filterItems(items, '  ').length, items.length);
});

test('buildRows puts a header before each group', () => {
  const rows = buildRows(buildItems(sources()));
  assert.deepEqual(rows.filter((r) => r.type === 'header').map((r) => (r as { label: string }).label), ['This repo', 'Scratch (this repo)', 'Scratch (global)', 'Scratch repos', 'Imported']);
  assert.equal(rows.filter((r) => r.type === 'item').length, 12);
  assert.deepEqual(buildRows([]), []);
});

test('buildArgv: parameters, then only the toggles the item supports; a dry run never also skips the question', () => {
  const items = buildItems(sources());
  const copy = items.find((i) => i.title === 'billing copy')!;
  const all = { dry: true, yes: true, plain: true, batch: '250' };
  assert.deepEqual(buildArgv(copy, all, { from: 'a.csv', limit: '' }), ['billing', 'copy', '--from', 'a.csv', '--dry-run', '--plain', '--batch-size', '250']);
  assert.deepEqual(buildArgv(copy, { ...all, dry: false }, { from: 'a b' }), ['billing', 'copy', '--from', 'a b', '--yes', '--plain', '--batch-size', '250']);
  assert.deepEqual(buildArgv(copy, defaultOptions(), {}, true), ['billing', 'copy', '--dry-run'], 'the Dry run button overrides the toggle');
  assert.deepEqual(buildArgv(copy, { ...all, batch: '0' }, {}).filter((a) => a === '--batch-size'), [], 'a bad batch size is not passed');
  const top = items.find((i) => i.title === 'rev top')!;
  assert.deepEqual(buildArgv(top, all, {}), ['rev', 'top', '--plain']);
  const lint = items.find((i) => i.title === 'lint')!;
  assert.deepEqual(buildArgv(lint, all, {}), ['lint']);
  assert.deepEqual(missingParams(copy, {}).map((p) => p.name), ['from']);
  assert.deepEqual(missingParams(copy, { from: 'x' }), []);
});

test('commandLine quotes what a shell would split and shows the folder it runs in', () => {
  assert.equal(shellWord('a.csv'), 'a.csv');
  assert.equal(shellWord("it's here"), `'it'\\''s here'`);
  assert.equal(shellWord(''), "''");
  assert.equal(commandLine(['billing', 'copy', '--from', 'my file.csv'], null), "pf billing copy --from 'my file.csv'");
  assert.equal(commandLine(['x'], '/dev/a b', '/dev/c'), "cd '/dev/a b' && pf x");
  assert.equal(commandLine(['x'], '/dev/c', '/dev/c'), 'pf x');
});

// ---- view ----

const size = { cols: 100, rows: 30 };
const rc = { c: plain, hover: null, cwd: '/dev/billing', heading: 'in billing' };

test('renderBrowser: one screen row per line, every hit-box on its row, toggles only where the item supports them', () => {
  const s = newState(buildItems(sources()));
  const r = renderBrowser(s, size, rc);
  assert.equal(r.lines.length, size.rows);
  assert.match(r.lines[0]!, /pf io\s+in billing\s+12 items/);
  const text = r.lines.map((l) => stripAnsi(l));
  const rowOf = (id: string) => r.buttons.find((b) => b.id === id)!.row;
  assert.match(text[rowOf('item:0') - 1]!, /^▸ billing copy/);
  assert.match(text[rowOf('item:1') - 1]!, /^ {2}billing check/);
  assert.match(text.join('\n'), /This repo 3/);
  const ids = r.buttons.map((b) => b.id);
  for (const id of ['toggle:dry', 'toggle:yes', 'toggle:plain', 'toggle:batch', 'run', 'dry', 'params', 'editor', 'reveal', 'copy', 'quit']) assert.ok(ids.includes(id), id);
  assert.match(text.join('\n'), /\$ pf billing copy/);
  assert.match(text.join('\n'), /params .*--from <string>\*/);
  // the buttons row is the one that holds Run
  assert.match(text[rowOf('run') - 1]!, /▶ Run/);

  // a script supports dry run and plain but not a batch size; a command supports nothing
  selectTitle(s, 'cleanup');
  const script = renderBrowser(s, size, rc).buttons.map((b) => b.id);
  assert.ok(script.includes('toggle:dry') && !script.includes('toggle:batch') && !script.includes('params'));
  selectTitle(s, 'lint');
  const cmd = renderBrowser(s, size, rc).buttons.map((b) => b.id);
  assert.ok(!cmd.includes('toggle:dry') && !cmd.includes('dry') && cmd.includes('run') && cmd.includes('editor'));
});

function selectTitle(s: ReturnType<typeof newState>, title: string): void {
  const v = filterItems(s.items, s.query);
  s.sel = v.findIndex((i) => i.title === title);
  assert.ok(s.sel >= 0, title);
}

const keys = (text: string) => parseInput(text).events;
const press = (x: number, y: number) => parseInput(`\x1b[<0;${x};${y}M`).events[0]!;

test('actionForInput: keys, typing, and clicks', () => {
  const s = newState(buildItems(sources()));
  const r = renderBrowser(s, size, rc);
  const act = (text: string) => actionForInput(s, keys(text)[0]!, r.buttons, r.listHeight);
  assert.deepEqual(act('\x1b[B'), { type: 'move', by: 1 });
  assert.deepEqual(act('\r'), { type: 'run', dry: null });
  assert.deepEqual(act('\t'), { type: 'toggle', id: 'dry' });
  assert.deepEqual(act('\x04'), { type: 'run', dry: true });
  assert.deepEqual(act('\x10'), { type: 'params' });
  assert.deepEqual(act('\x0f'), { type: 'editor' });
  assert.deepEqual(act('\x19'), { type: 'copy' });
  assert.deepEqual(act('x'), { type: 'query', text: 'x' });
  assert.deepEqual(act('\x1b'), { type: 'quit' }, 'Escape with no filter quits');
  assert.deepEqual(act('\x03'), { type: 'quit' });
  assert.equal(act(' '), null, 'a space is not a filter start');
  setQuery(s, 'ab');
  assert.deepEqual(act('\x1b'), { type: 'query', text: '' }, 'Escape clears the filter first');
  assert.deepEqual(act('\x7f'), { type: 'query', text: 'a' });
  assert.deepEqual(act(' '), { type: 'query', text: 'ab ' });
  setQuery(s, '');

  const r2 = renderBrowser(s, size, rc);
  const click = (id: string) => {
    const b = r2.buttons.find((x) => x.id === id)!;
    return actionForInput(s, press(b.x1 + 1, b.row), r2.buttons, r2.listHeight);
  };
  assert.deepEqual(click('item:2'), { type: 'select', index: 2 });
  assert.deepEqual(click('run'), { type: 'run', dry: null });
  assert.deepEqual(click('dry'), { type: 'run', dry: true });
  assert.deepEqual(click('toggle:plain'), { type: 'toggle', id: 'plain' });
  assert.deepEqual(click('toggle:batch'), { type: 'batch-edit' });
  assert.deepEqual(click('quit'), { type: 'quit' });
  assert.equal(actionForInput(s, press(1, 1), r2.buttons, r2.listHeight), null, 'a click on nothing does nothing');
  const move = actionForInput(s, parseInput('\x1b[<35;5;1M').events[0]!, r2.buttons, r2.listHeight);
  assert.deepEqual(move, { type: 'hover', id: null });
  assert.deepEqual(actionForInput(s, parseInput('\x1b[<65;5;5M').events[0]!, r2.buttons, r2.listHeight), { type: 'move', by: 3 });
});

test('applyAction: selection stays in range, the filter resets it, toggles flip, the batch size is edited and checked', () => {
  const s = newState(buildItems(sources()));
  const hov: (string | null)[] = [];
  const run = (a: BrowseAction) => applyAction(s, a, (id) => hov.push(id));
  run({ type: 'move', by: -5 });
  assert.equal(s.sel, 0);
  run({ type: 'move', by: 500 });
  assert.equal(s.sel, 11);
  run({ type: 'query', text: 'rev' });
  assert.equal(s.sel, 0);
  assert.equal(selected(s)!.title, 'rev top');
  run({ type: 'toggle', id: 'dry' });
  assert.equal(s.opts.dry, true);
  run({ type: 'hover', id: 'run' });
  assert.deepEqual(hov, ['run']);
  // a query that only reads has no batch size to edit
  assert.equal(run({ type: 'batch-edit' }), false);
  run({ type: 'query', text: 'copy' });
  assert.equal(run({ type: 'batch-edit' }), true);
  assert.equal(s.editingBatch, true);
  const r = renderBrowser(s, size, rc);
  assert.deepEqual(actionForInput(s, keys('5')[0]!, r.buttons, r.listHeight), { type: 'batch-text', text: '5' });
  assert.equal(actionForInput(s, keys('x')[0]!, r.buttons, r.listHeight), null);
  run({ type: 'batch-text', text: '0' });
  run({ type: 'batch-done' });
  assert.equal(s.opts.batch, '', 'an invalid size is dropped');
  assert.match(s.status ?? '', /batch size/);
  assert.equal(s.editingBatch, false);
});

test('a tiny terminal still draws and the list keeps the selection in view', () => {
  const s = newState(buildItems(sources()));
  s.sel = 11;
  const r = renderBrowser(s, { cols: 40, rows: 14 }, rc);
  const text = r.lines.map((l) => stripAnsi(l));
  assert.ok(text.some((l) => l.startsWith('▸ bad')), 'the selected row is visible');
  assert.equal(r.lines.length, 14);
});

// ---- load ----

const LIBRARY = JSON.stringify({
  schema: 1,
  scratches: [
    { name: 'cleanup', scope: 'global', kind: 'script', summary: 's', dir: '/h/a', entry: null, shortcuts: [] },
    { name: 'bundle', scope: 'global', kind: 'pipes', summary: 'b', dir: '/h/b', entry: null, shortcuts: [] },
    { dir: '/missing/name' },
  ],
  problems: [],
  imported: [
    { name: 'pipe-x', package: '@pulpfixer/pipe-x', version: '1', kind: 'pipes', dir: '/h/x', loaded: true, error: null },
    { name: 'io-y', package: '@pulpfixer/io-y', version: '1', kind: 'io', dir: '/h/y', loaded: true, error: null },
  ],
  repos: [
    { name: 'me', dir: '/dev/me', current: true, kind: 'pipes', package: 'me', commands: [] },
    { name: 'other', dir: '/dev/other', current: false, kind: 'queries', package: 'other', commands: [{ name: 'go', summary: 'go' }] },
  ],
});

test('parseLibrary keeps what the browser needs and drops malformed entries', () => {
  const lib = parseLibrary(LIBRARY)!;
  assert.deepEqual(lib.scratches.map((s) => s.name), ['cleanup', 'bundle']);
  assert.deepEqual(lib.repos.map((r) => [r.name, r.current, r.package, r.commands.length]), [['me', true, 'me', 0], ['other', false, 'other', 1]]);
  assert.equal(lib.imported.length, 2);
  assert.equal(parseLibrary('not json'), null);
  assert.equal(parseLibrary(JSON.stringify({ schema: 2 })), null);
});

test('loadSources asks pf for the library and for each package catalog once, with the right folder', async () => {
  const calls: string[] = [];
  const catalog = (kind: 'pipes' | 'queries', name: string) => JSON.stringify({ schema: 1, name, summary: 's', kind, [kind]: [{ name: 'one', summary: 'one', usage: 'u', params: [], writes: kind === 'pipes' ? null : false }] });
  const run: Capture = async (argv, cwd) => {
    const line = argv.slice(1).join(' ');
    calls.push(`${cwd}: ${line}`);
    if (line === 'sdk library --json') return { code: 0, stdout: LIBRARY, stderr: '' };
    if (line === 'x list --json') return { code: 0, stdout: catalog('pipes', 'x'), stderr: '' };
    if (line === 'other list --json') return { code: 1, stdout: '', stderr: 'pf v8.29 (v5.11)\nnot trusted\nmore' };
    if (line === 'here list --json') return { code: 0, stdout: catalog('pipes', 'here'), stderr: '' };
    return { code: 1, stdout: 'garbage', stderr: '' };
  };
  const src = await loadSources({ cwd: '/work', here: { root: '/dev/here', pkg: 'here', commands: [] }, pf: ['pf'], run });
  assert.deepEqual(calls.sort(), [
    '/dev/here: here list --json',
    '/dev/other: other list --json',
    '/work: bundle list --json',
    '/work: sdk library --json',
    '/work: x list --json',
  ]);
  const other = src.catalogs.get(catalogKey('/dev/other', 'other'))!;
  assert.equal(other.ok, false);
  assert.match(!other.ok ? other.error : '', /not trusted.*run pf once inside it/);
  const bundle = src.catalogs.get(catalogKey(null, 'bundle'))!;
  assert.equal(bundle.ok, false, 'an unreadable list is a reason, not a crash');
  assert.equal(src.catalogs.get(catalogKey('/dev/here', 'here'))!.ok, true);
  const items = buildItems(src);
  assert.ok(items.some((i) => i.title === 'here one' && i.group === 'here'));
  assert.ok(items.some((i) => i.title === 'x one' && i.group === 'imported'));
});

test('loadSources survives a pf that cannot list the library', async () => {
  const src = await loadSources({ cwd: '/w', here: null, pf: ['pf'], run: async () => ({ code: 1, stdout: '', stderr: 'boom' }) });
  assert.equal(src.library, null);
  assert.deepEqual(buildItems(src), []);
});

// ---- the command without a terminal ----

test('pf io browse --json lists the items as data, in order, with the command to run each', async () => {
  const run: Capture = async (argv) => {
    const line = argv.slice(1).join(' ');
    if (line === 'sdk library --json') return { code: 0, stdout: LIBRARY, stderr: '' };
    return { code: 1, stdout: '', stderr: 'no' };
  };
  const written: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => (written.push(String(s)), true)) as never;
  let code: number;
  try {
    code = await browseCommand(ctx(), ['--json'], undefined, { pf: ['pf'], run });
  } finally {
    process.stdout.write = orig;
  }
  assert.equal(code, 0);
  const doc = JSON.parse(written.join('')) as { schema: number; items: { title: string; command: string; group: string; broken: string | null }[] };
  assert.equal(doc.schema, 1);
  assert.deepEqual(doc.items.map((i) => i.title), ['cleanup', 'bundle', 'other', 'go', 'x']);
  assert.equal(doc.items.find((i) => i.title === 'cleanup')!.command, 'pf cleanup');
  assert.match(doc.items.find((i) => i.title === 'go')!.command, /^cd \/dev\/other && pf go$/);
  assert.ok(doc.items.find((i) => i.title === 'other')!.broken);
  assert.equal(itemsDocument([], '/x') !== null, true);
});

test('pf io browse refuses extra words with exit 2', async () => {
  const errors: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((s: string) => (errors.push(String(s)), true)) as never;
  try {
    assert.equal(await browseCommand(ctx(), ['what'], undefined, { pf: ['pf'], run: async () => ({ code: 1, stdout: '', stderr: '' }) }), 2);
  } finally {
    process.stderr.write = orig;
  }
  assert.match(errors.join(''), /unexpected what/);
});

// ---- the live loop, with a fake terminal ----

function fakeTerminal() {
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, setEncoding() {}, resume() {}, pause() {} });
  const frames: string[] = [];
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 100, rows: 30, write: (s: string) => frames.push(s) });
  return { stdin, stdout, frames, type: (s: string) => stdin.emit('data', s) };
}
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const lastScreen = (frames: string[]) => stripAnsi(frames.filter((f) => f.startsWith('\x1b[H')).at(-1) ?? '');

function deps(t: ReturnType<typeof fakeTerminal>, log: { ran: [string[], string][]; launched: string[][]; copied: string[] }): BrowseDeps {
  return {
    pf: ['pf'],
    terminal: t as never,
    runInherit: async (argv, cwd) => (log.ran.push([[...argv], cwd]), 0),
    launch: async (argv) => (log.launched.push([...argv]), null),
    copy: (text) => (log.copied.push(text), true),
    pause: async () => {},
  };
}

test('browseOnce: type to filter, click an item, run it; the terminal is given back', async () => {
  const t = fakeTerminal();
  const s = newState(buildItems(sources()));
  const log = { ran: [], launched: [], copied: [] };
  const p = browseOnce(s, deps(t, log), { cwd: '/dev/billing', heading: 'in billing' });
  await tick();
  assert.match(lastScreen(t.frames), /billing copy/);
  t.type('rev');
  await tick();
  assert.match(lastScreen(t.frames), /Filter\s+rev/);
  assert.match(lastScreen(t.frames), /2 of 12 items/);
  t.type('\x1b[B'); // down to "rev reset"
  await tick();
  t.type('\x04'); // dry run
  const intent = await p;
  assert.equal(intent.type, 'run');
  if (intent.type === 'run') assert.deepEqual(intent.argv, ['rev', 'reset', '--dry-run']);
  assert.ok(t.frames.some((f) => f.includes('\x1b[?1049l')), 'the alternate screen is left');
});

test('browseOnce: copy and the editor go through the deps and the screen stays', async () => {
  const t = fakeTerminal();
  const s = newState(buildItems(sources()));
  const log = { ran: [] as [string[], string][], launched: [] as string[][], copied: [] as string[] };
  const p = browseOnce(s, deps(t, log), { cwd: '/dev/billing', heading: 'x' });
  await tick();
  t.type('\x19'); // ^Y
  await tick();
  assert.deepEqual(log.copied, ['pf billing copy']);
  assert.match(lastScreen(t.frames), /copied: pf billing copy/);
  t.type('\x0f'); // ^O
  await tick();
  assert.deepEqual(log.launched, [['cursor', '/dev/billing']]);
  t.type('\x1b');
  assert.equal((await p).type, 'quit');
});

test('runBrowser: runs a pick through pf in its folder, comes back, remembers the choice, then quits', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-browse-'));
  const old = process.env.PF_HOME;
  process.env.PF_HOME = home;
  const quiet = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as never;
  try {
    const t = fakeTerminal();
    const log = { ran: [] as [string[], string][], launched: [] as string[][], copied: [] as string[] };
    const items = buildItems(sources());
    const done = runBrowser({ items, cwd: '/work', heading: 'x' }, deps(t, log));
    await tick();
    t.type('orders');
    await tick();
    t.type('\r');
    await tick(40);
    assert.deepEqual(log.ran, [[['pf', 'orders', 'load'], '/dev/pipe-orders']]);
    // back in the browser: quit
    t.type('\x1b'); // clears the filter
    await tick();
    t.type('\x1b');
    assert.equal(await done, 0);
    // the next browser starts on the same item
    const t2 = fakeTerminal();
    const again = runBrowser({ items, cwd: '/work', heading: 'x' }, deps(t2, log));
    await tick();
    assert.match(lastScreen(t2.frames), /▸ orders load/);
    t2.type('\x03');
    assert.equal(await again, 0);
  } finally {
    process.stderr.write = quiet;
    if (old === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = old;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a broken item cannot be run, only looked at', () => {
  const s = newState(buildItems(sources()));
  selectTitle(s, 'bad');
  const r = renderBrowser(s, size, rc);
  assert.ok(!r.buttons.some((b) => b.id === 'run' || b.id === 'copy'));
  assert.equal(actionForInput(s, keys('\r')[0]!, r.buttons, r.listHeight), null);
  assert.ok(selected(s)!.broken);
});

// ---- toolsets: rows under rows ----

function treeSources(): BrowseSources {
  return {
    here: {
      root: '/dev/tools',
      pkg: null,
      commands: [
        { name: 'lint', summary: 'check it', argv: ['lint'] },
        { name: 'data fetch', summary: 'get it', argv: ['data', 'fetch'], toolset: 'data' },
        { name: 'data deep dig', summary: 'dig', argv: ['data', 'deep', 'dig'], toolset: 'data deep' },
        { name: 'data pack', summary: 'pack it', argv: ['data', 'pack'], toolset: 'data' },
      ],
    },
    library: {
      scratches: [
        {
          name: 'etl', scope: 'global', kind: 'toolset', summary: 'the etl', dir: '/h/actions/etl', entry: null, path: ['etl'],
          children: [
            { name: 'fetch', scope: 'global', kind: 'script', summary: 'fetch', dir: '/h/actions/etl/fetch', entry: null, path: ['etl', 'fetch'] },
            { name: 'clean', scope: 'global', kind: 'script', summary: 'clean', dir: '/h/actions/etl/clean', entry: null, path: ['etl', 'clean'] },
          ],
        },
        { name: 'solo', scope: 'global', kind: 'script', summary: 'one', dir: '/h/actions/solo', entry: null },
      ],
      repos: [],
      imported: [],
    },
    catalogs: new Map(),
  };
}

test('buildItems: a toolset is a row with its tools after it, one level deeper', () => {
  const items = buildItems(treeSources());
  assert.deepEqual(
    items.map((i) => [i.title, i.kind, i.depth, i.parent ? items.find((p) => p.id === i.parent)!.title : null]),
    [
      ['lint', 'command', 0, null],
      ['data', 'toolset', 0, null],
      ['fetch', 'command', 1, 'data'],
      ['pack', 'command', 1, 'data'],
      ['deep', 'toolset', 1, 'data'],
      ['dig', 'command', 2, 'deep'],
      ['etl', 'toolset', 0, null],
      ['fetch', 'script', 1, 'etl'],
      ['clean', 'script', 1, 'etl'],
      ['solo', 'script', 0, null],
    ],
  );
  const by = (t: string) => items.find((i) => i.title === t && i.kind === 'toolset')!;
  assert.deepEqual(by('data').argv, ['data']);
  assert.deepEqual(items.find((i) => i.title === 'dig')!.argv, ['data', 'deep', 'dig'], 'a tool runs by its whole path');
  assert.deepEqual(items.filter((i) => i.title === 'fetch' && i.kind === 'script')[0]!.argv, ['etl', 'fetch']);
  assert.equal(by('data').summary, '3 tools');
  assert.deepEqual(by('data').can, []);
  assert.equal(new Set(items.map((i) => i.id)).size, items.length, 'ids are unique');
});

test('the tree: closed toolsets hide their tools, Enter and the arrows open and close, a filter shows matches in closed sets', () => {
  const s = newState(buildItems(treeSources()));
  const r = () => renderBrowser(s, size, rc);
  const titles = () => view(s).items.map((i) => i.title);
  assert.deepEqual(titles(), ['lint', 'data', 'etl', 'solo'], 'closed to start');
  const act = (text: string) => actionForInput(s, keys(text)[0]!, r().buttons, r().listHeight);
  const go = (text: string) => {
    const a = act(text);
    assert.ok(a, text);
    assert.ok(applyAction(s, a!, () => undefined));
    return a!;
  };

  go('\x1b[B'); // down to data
  assert.equal(selected(s)!.title, 'data');
  assert.deepEqual(act('\r'), { type: 'open', open: null }, 'Enter on a toolset opens it, never runs it');
  assert.deepEqual(act('\x1b[C'), { type: 'open', open: true });
  go('\x1b[C');
  assert.deepEqual(titles(), ['lint', 'data', 'fetch', 'pack', 'deep', 'etl', 'solo']);
  assert.equal(selected(s)!.title, 'data', 'the selection stays on the toolset');
  assert.deepEqual(act('\x1b[C'), { type: 'move', by: 1 }, 'Right on an open toolset steps into it');
  go('\x1b[B');
  assert.equal(selected(s)!.title, 'fetch');
  assert.deepEqual(act('\x1b[D'), { type: 'parent' }, 'Left on a tool goes to its toolset');
  go('\x1b[D');
  assert.equal(selected(s)!.title, 'data');
  go('\x1b[D');
  assert.deepEqual(titles(), ['lint', 'data', 'etl', 'solo'], 'Left on an open toolset closes it');
  assert.equal(selected(s)!.title, 'data');

  // the screen: indent, glyphs, the button names the action
  const text = r().lines.map(stripAnsi).join('\n');
  assert.match(text, /\+ data/);
  assert.match(text, /Open ⏎/);
  go('\r');
  const open = r().lines.map(stripAnsi).join('\n');
  assert.match(open, /- data/);
  assert.match(open, /^ {4}fetch/m);
  assert.match(open, /Close ⏎/);

  // a filter finds a tool inside a closed set, and keeps the set above it
  go('\x1b[D');
  s.open.clear();
  setQuery(s, 'dig');
  assert.deepEqual(titles(), ['data', 'deep', 'dig'], 'the matching tool and the toolsets it sits in');
  setQuery(s, 'etl');
  assert.deepEqual(titles(), ['etl', 'fetch', 'clean'], 'a matching toolset brings its own tools');
  assert.equal(actionForInput(s, keys('\x1b[D')[0]!, [], 5), null, 'with a filter typed, the arrows are for the caret');
  setQuery(s, '');
  assert.deepEqual(titles(), ['lint', 'data', 'etl', 'solo']);
});

test('the tree: a click on a toolset row opens it; running a tool inside runs its whole path', () => {
  const s = newState(buildItems(treeSources()));
  const r = renderBrowser(s, size, rc);
  const row = r.buttons.find((b) => b.id === 'item:1')!;
  const a = actionForInput(s, press(row.x1 + 1, row.row), r.buttons, r.listHeight);
  assert.deepEqual(a, { type: 'open', open: null, index: 1 });
  applyAction(s, a!, () => undefined);
  assert.equal(selected(s)!.title, 'data');
  assert.ok(s.open.has(selected(s)!.id));
  s.sel = view(s).items.findIndex((i) => i.title === 'fetch');
  const it = selected(s)!;
  assert.deepEqual(buildArgv(it, s.opts, {}), ['data', 'fetch']);
  assert.match(commandLine(buildArgv(it, s.opts, {}), it.cwd, '/dev/tools'), /^pf data fetch$/);
});

test('newState opens what the remembered row sits in', () => {
  const items = buildItems(treeSources());
  const dig = items.find((i) => i.title === 'dig')!;
  const s = newState(items, {}, dig.id);
  assert.equal(selected(s)!.title, 'dig');
  assert.deepEqual([...s.open].map((id) => items.find((i) => i.id === id)!.title).sort(), ['data', 'deep']);
});

test('parseLibrary reads the tools of a toolset and the words of a command', () => {
  const lib = parseLibrary(
    JSON.stringify({
      schema: 1,
      scratches: [{ name: 'etl', scope: 'repo', kind: 'toolset', summary: 's', dir: '/a', entry: null, path: ['etl'], children: [{ name: 'fetch', scope: 'repo', kind: 'script', summary: '', dir: '/a/fetch', entry: null, path: ['etl', 'fetch'], children: [] }, { nope: 1 }] }],
      repos: [{ name: 'r', dir: '/r', current: false, kind: 'commands', package: null, commands: [{ name: 'data fetch', summary: 'x', argv: ['data', 'fetch'], toolset: 'data' }, { name: 'plain', summary: 'y' }] }],
    }),
  )!;
  assert.deepEqual(lib.scratches[0]!.children!.map((c) => [c.name, c.path]), [['fetch', ['etl', 'fetch']]]);
  assert.deepEqual(lib.repos[0]!.commands, [{ name: 'data fetch', summary: 'x', argv: ['data', 'fetch'], toolset: 'data' }, { name: 'plain', summary: 'y' }]);
});

test('a saga is a row with its stages under it; a stage runs from there and shares the saga values', () => {
  const sagas = [
    {
      name: 'deliver',
      summary: 'Fetch and pack',
      usage: 'pf etl deliver [--month <month>] [--from <stage>] [--only <stage>] [--dry-run] [--yes] [--batch-size <n>]',
      params: [{ name: 'month', flag: '--month', type: 'string' as const, required: true, default: null, help: '', choices: null }],
      writes: true,
      stages: [
        { id: 'download', label: 'Download', limit: 1, steps: [{ id: 'fetch', label: 'fetch', kind: 'pipe' as const, writes: false }] },
        { id: 'pack', label: 'Pack', limit: 1, steps: [{ id: 'zip', label: 'zip', kind: 'shell' as const, writes: true }] },
      ],
    },
  ];
  const src: BrowseSources = {
    here: { root: '/dev/etl', pkg: 'etl', commands: [] },
    library: null,
    catalogs: new Map<string, CatalogResult>([[catalogKey('/dev/etl', 'etl'), { ok: true, kind: 'pipes', items: [item('copy')], sagas }]]),
  };
  const items = buildItems(src);
  assert.deepEqual(
    items.map((i) => [i.kind, i.title, i.depth]),
    [['pipe', 'etl copy', 0], ['saga', 'etl deliver', 0], ['stage', '1. Download', 1], ['stage', '2. Pack', 1]],
  );
  const [, saga, s1, s2] = items;
  assert.deepEqual(saga!.argv, ['etl', 'deliver']);
  assert.deepEqual(s2!.argv, ['etl', 'deliver', '--from', 'pack']);
  assert.equal(s1!.writes, false);
  assert.equal(s2!.writes, true);
  assert.equal(s2!.valuesFrom, saga!.id);
  assert.ok(saga!.can.includes('batch'));
  const st = newState(items);
  assert.deepEqual(view(st).items.map((i) => i.title), ['etl copy', 'etl deliver'], 'stages are closed to start');
  assert.deepEqual(buildArgv(s2!, defaultOptions(), { month: '2026-10' }), ['etl', 'deliver', '--from', 'pack', '--month', '2026-10']);
});
