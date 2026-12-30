#!/usr/bin/env node
// Sample helper of the {{name}} skill: node scripts/hello.mjs [<who>]
// Plain Node, no dependencies. Replace it with the skill's real work, or delete it.
const who = process.argv.slice(2).find((a) => !a.startsWith('-')) ?? 'world';
console.log(`hello ${who}, from the {{name}} skill`);
