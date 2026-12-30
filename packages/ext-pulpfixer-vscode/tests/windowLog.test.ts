import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { focusLine, loggablePath, logFocus, pfHome, windowLogFile } from '../src/windowLog.ts';

test('pfHome follows PF_HOME, else ~/.pf', () => {
	assert.equal(pfHome({ PF_HOME: '/x' }, '/h'), '/x');
	assert.equal(pfHome({}, '/h'), path.join('/h', '.pf'));
});

test('focusLine is one JSON line in the format pf reads', () => {
	const line = focusLine('/w/repo', new Date(Date.UTC(2026, 11, 1, 12)));
	assert.equal(line, '{"at":"2026-12-01T12:00:00.000Z","path":"/w/repo","via":"focus"}\n');
});

test('loggablePath takes absolute local paths only', () => {
	assert.equal(loggablePath('/w/repo/'), '/w/repo');
	assert.equal(loggablePath('relative'), null);
	assert.equal(loggablePath(undefined), null);
	assert.equal(loggablePath('/a\0b'), null);
});

test('logFocus appends to the log only when pf home exists', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-winlog-'));
	const missing = path.join(root, 'no-pf');
	assert.equal(logFocus('/w/a', missing), false);
	assert.equal(fs.existsSync(missing), false);

	const pf = path.join(root, '.pf');
	fs.mkdirSync(pf);
	assert.equal(logFocus('/w/a', pf, new Date(1000)), true);
	assert.equal(logFocus('/w/b', pf, new Date(2000)), true);
	assert.equal(logFocus('nope', pf), false);
	const lines = fs.readFileSync(windowLogFile(pf), 'utf8').trim().split('\n').map(l => JSON.parse(l));
	assert.deepEqual(lines.map(l => l.path), ['/w/a', '/w/b']);
	assert.equal(fs.statSync(windowLogFile(pf)).mode & 0o777, 0o600);
});
