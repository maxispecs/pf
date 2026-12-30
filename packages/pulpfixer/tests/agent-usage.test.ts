import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { newStreamState, renderEvent, usageRecord } from '../src/agent/stream.js';
import { appendUsage, describeUsage, formatTokens, groupUsage, parseSince, parseUsage, parseUsageLog, readUsage, sumUsage, totalTokens, type UsageRecord } from '../src/agent/usage.js';
import type { Palette } from '@pulpfixer/kit/ui/palette';

const id = (s: string) => s;
const off: Palette = { on: false, bold: id, dim: id, red: id, green: id, yellow: id, blue: id, magenta: id, cyan: id, brand: id, boldBrand: id, inverse: id, fg: (_n, s) => s };
const ev = (o: unknown) => JSON.stringify(o);

test('parseUsage reads Claude and Cursor shapes and nothing else', () => {
  assert.deepEqual(parseUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, service_tier: 'x' }), { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 });
  assert.deepEqual(parseUsage({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 2 }), { input: 7, output: 3, cacheRead: 1, cacheWrite: 2 });
  assert.deepEqual(parseUsage({ output_tokens: 4 }), { input: 0, output: 4, cacheRead: 0, cacheWrite: 0 });
  assert.equal(parseUsage({}), null);
  assert.equal(parseUsage(undefined), null);
  assert.equal(parseUsage({ input_tokens: -1, output_tokens: 'many' }), null);
});

test('token counts are shown short', () => {
  assert.deepEqual([950, 1000, 8200, 12_400, 1_300_000].map(formatTokens), ['950', '1k', '8.2k', '12k', '1.3M']);
  assert.equal(describeUsage({ input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }), '1.2k tokens');
  assert.equal(describeUsage({ input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0 }), '4.2k tokens (3k cached)');
});

test('the closing line and the log record carry the tokens of a run', () => {
  const s = newStreamState();
  renderEvent(ev({ type: 'system', subtype: 'init', model: 'opus' }), s, off);
  const line = renderEvent(ev({ type: 'result', subtype: 'success', duration_ms: 12_400, num_turns: 4, total_cost_usd: 0.123, usage: { input_tokens: 1000, output_tokens: 500 } }), s, off)[0]!;
  assert.match(line, /agent finished in 12s, 4 turns, 1\.5k tokens, \$0\.12/);
  const now = new Date('2026-12-02T10:00:00Z');
  assert.deepEqual(usageRecord(s, 'claude', '/repo', now), {
    input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, at: now.toISOString(), agent: 'claude', cwd: '/repo', ok: true, model: 'opus', turns: 4, costUsd: 0.123, durationMs: 12_400,
  });
});

test('a failed run still counts; a run with no usage or no result does not', () => {
  const s = newStreamState();
  renderEvent(ev({ type: 'result', subtype: 'error_max_turns', is_error: true, usage: { inputTokens: 5, outputTokens: 5 } }), s, off);
  assert.equal(usageRecord(s, 'cursor', '/r')?.ok, false);
  const none = newStreamState();
  renderEvent(ev({ type: 'result', subtype: 'success' }), none, off);
  assert.equal(usageRecord(none, 'cursor', '/r'), null);
  assert.equal(usageRecord(newStreamState(), 'cursor', '/r'), null);
});

const rec = (over: Partial<UsageRecord>): UsageRecord => ({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, at: '2026-12-01T10:00:00.000Z', agent: 'claude', cwd: '/a', ok: true, ...over });

test('the log is append-only JSON lines, owner-only, and bad lines are skipped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-usage-'));
  const file = path.join(dir, 'agent', 'usage.jsonl');
  assert.deepEqual(readUsage(file), []);
  assert.ok(appendUsage(rec({}), file));
  assert.ok(appendUsage(rec({ agent: 'cursor', model: 'm', costUsd: 0.5 }), file));
  fs.appendFileSync(file, 'not json\n{"at":"nope","agent":"x","cwd":"/","input":1}\n{"at":"2026-12-01T00:00:00Z","agent":"x","cwd":"/"}\n');
  const read = readUsage(file);
  assert.equal(read.length, 2);
  assert.equal(read[1]!.model, 'm');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(appendUsage(rec({}), path.join(file, 'inside-a-file', 'x.jsonl')), false);
  assert.deepEqual(parseUsageLog(''), []);
});

test('grouping totals runs by agent, model, repo and day', () => {
  const rs = [
    rec({}),
    rec({ input: 1000, output: 0, model: 'opus', cwd: '/b', at: '2026-12-02T09:00:00.000Z', costUsd: 0.25 }),
    rec({ agent: 'cursor', cacheRead: 400, at: '2026-12-02T11:00:00.000Z', costUsd: 0.25 }),
  ];
  const byAgent = groupUsage(rs, 'agent');
  assert.deepEqual(byAgent.map((g) => [g.key, g.runs, totalTokens(g)]), [['claude', 2, 1150], ['cursor', 1, 550]]);
  assert.equal(byAgent[0]!.costUsd, 0.25);
  assert.deepEqual(groupUsage(rs, 'model').map((g) => g.key), ['opus', '(unknown)']);
  assert.deepEqual(groupUsage(rs, 'day').map((g) => [g.key, g.runs]), [['2026-12-02', 2], ['2026-12-01', 1]]);
  const all = sumUsage(rs);
  assert.deepEqual([all.runs, totalTokens(all), all.costUsd], [3, 1700, 0.5]);
  assert.equal(sumUsage([]).runs, 0);
});

test('--since takes hours, days, weeks, months or a date', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  assert.equal(parseSince('24h', now), now - 86_400_000);
  assert.equal(parseSince('7d', now), now - 7 * 86_400_000);
  assert.equal(parseSince('2w', now), now - 14 * 86_400_000);
  assert.equal(parseSince('1m', now), now - 30 * 86_400_000);
  assert.equal(parseSince('2026-12-01', now), Date.parse('2026-12-01'));
  assert.equal(parseSince('soon', now), null);
  assert.equal(parseSince('-3d', now), null);
});
