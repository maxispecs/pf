import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContextHold } from '../src/contextHold.ts';

function clock() {
	let t = 1000;
	return { now: () => t, advance: (ms: number) => (t += ms) };
}

test('the first answer is applied, a repeat is not', () => {
	const hold = new ContextHold(3000, clock().now);
	assert.deepEqual(hold.decide('k', true), { value: true, changed: true, recheck: false });
	assert.deepEqual(hold.decide('k', true), { value: true, changed: false, recheck: false });
});

test('a view that was never shown is set hidden once', () => {
	const hold = new ContextHold(3000, clock().now);
	assert.deepEqual(hold.decide('k', false), { value: false, changed: true, recheck: false });
	assert.deepEqual(hold.decide('k', false), { value: false, changed: false, recheck: false });
});

test('a shown view stays through a short dip and asks for a recheck', () => {
	const c = clock();
	const hold = new ContextHold(3000, c.now);
	hold.decide('k', true);
	assert.deepEqual(hold.decide('k', false), { value: true, changed: false, recheck: true });
	c.advance(1000);
	assert.deepEqual(hold.decide('k', false), { value: true, changed: false, recheck: true });
	// The file came back: nothing changed for the view, and the countdown is gone.
	assert.deepEqual(hold.decide('k', true), { value: true, changed: false, recheck: false });
	c.advance(5000);
	assert.deepEqual(hold.decide('k', false), { value: true, changed: false, recheck: true });
});

test('a view that stays wanted off is hidden after the grace period', () => {
	const c = clock();
	const hold = new ContextHold(3000, c.now);
	hold.decide('k', true);
	hold.decide('k', false);
	c.advance(3000);
	assert.deepEqual(hold.decide('k', false), { value: false, changed: true, recheck: false });
	assert.deepEqual(hold.decide('k', true), { value: true, changed: true, recheck: false });
});

test('keys are independent', () => {
	const c = clock();
	const hold = new ContextHold(3000, c.now);
	hold.decide('a', true);
	hold.decide('b', true);
	hold.decide('a', false);
	c.advance(3000);
	assert.equal(hold.decide('a', false).value, false);
	assert.equal(hold.decide('b', true).value, true);
});
