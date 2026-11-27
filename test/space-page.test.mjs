// space/index.html and docs/SPACE-UI.md must agree: every operation the page calls is documented and implemented by the demo backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const page = readFileSync(resolve(root, 'space/index.html'), 'utf8');
const doc = readFileSync(resolve(root, 'docs/SPACE-UI.md'), 'utf8');
const script = page.match(/<script>([\s\S]*)<\/script>/)[1];

test('the page script compiles', () => {
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'space/index.html' }));
  assert.match(page, /^<!doctype html>/i);
  assert.match(page, /<meta charset="utf-8">/);
  assert.equal(/https?:\/\/(?!你的后端)[^'"\s]+\.(?:js|css)|fonts\.googleapis/.test(page), false, 'no external resources');
});

test('every operation the page calls is in the docs table and in the demo backend', () => {
  const called = new Set([...script.matchAll(/call\('(\w+)'/g)].map(m => m[1]));
  const demo = new Set([...script.matchAll(/case '(\w+)':/g)].map(m => m[1]));
  const documented = new Set([...doc.matchAll(/^\| `(\w+)` \|/gm)].map(m => m[1]));
  assert.equal(called.size, 14);
  for (const op of called) {
    assert.ok(documented.has(op), `${op} is not documented in docs/SPACE-UI.md`);
    assert.ok(demo.has(op), `${op} is not implemented by the demo backend`);
  }
});
