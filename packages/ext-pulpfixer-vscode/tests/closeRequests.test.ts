import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CLOSE_MAX_AGE_MS, closeDir, closeFileName, takeCloseRequest, watchCloseRequests } from '../src/closeRequests.ts';

const home = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'bg-close-'));

function leave(pf: string, folder: string, at: number, asPath: string = folder): string {
	const file = path.join(closeDir(pf), closeFileName(folder));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ at: new Date(at).toISOString(), path: asPath }) + '\n');
	return file;
}

test('the request file name matches the one pf writes', () => {
	// the same pinned value is in plugin-system's switcher test: the two packages cannot import each other
	assert.equal(closeFileName('/w/a'), '2d00e6ed0f99628437238afccb181601.json');
	assert.notEqual(closeFileName('/w/a'), closeFileName('/w/b'));
});

test('takeCloseRequest serves a fresh request for this folder once and removes it', () => {
	const pf = home();
	const now = Date.now();
	const file = leave(pf, '/w/a', now - 1000);
	assert.equal(takeCloseRequest('/w/a', pf, now), true);
	assert.equal(fs.existsSync(file), false);
	assert.equal(takeCloseRequest('/w/a', pf, now), false);
});

test('a stale, foreign or broken request closes nothing (and is removed)', () => {
	const pf = home();
	const now = Date.now();
	const stale = leave(pf, '/w/a', now - CLOSE_MAX_AGE_MS - 1000);
	assert.equal(takeCloseRequest('/w/a', pf, now), false);
	assert.equal(fs.existsSync(stale), false);

	leave(pf, '/w/a', now, '/w/other');
	assert.equal(takeCloseRequest('/w/a', pf, now), false);

	const broken = path.join(closeDir(pf), closeFileName('/w/b'));
	fs.writeFileSync(broken, '{nope');
	assert.equal(takeCloseRequest('/w/b', pf, now), false);
	assert.equal(takeCloseRequest('/w/none', pf, now), false);
});

test('watchCloseRequests does nothing without pf home, and answers a request that was already there', () => {
	const missing = path.join(home(), 'no-pf');
	let closed = 0;
	watchCloseRequests('/w/a', missing, () => closed++)();
	assert.equal(fs.existsSync(missing), false);

	const pf = home();
	leave(pf, '/w/a', Date.now());
	const stop = watchCloseRequests('/w/a', pf, () => closed++);
	stop();
	assert.equal(closed, 1);
});

test('watchCloseRequests notices a request that arrives later, only for its own folder', async () => {
	const pf = home();
	fs.mkdirSync(closeDir(pf), { recursive: true });
	let closed = 0;
	const stop = watchCloseRequests('/w/a', pf, () => closed++);
	try {
		leave(pf, '/w/b', Date.now());
		leave(pf, '/w/a', Date.now());
		for (let i = 0; i < 50 && closed === 0; i++) {
			await new Promise((r) => setTimeout(r, 40));
		}
		assert.equal(closed, 1);
		assert.equal(fs.existsSync(path.join(closeDir(pf), closeFileName('/w/b'))), true);
	} finally {
		stop();
	}
});
