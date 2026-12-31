/**
 * The public pages: retired URLs, and the rentals page staying in step with the catalog.
 * Run (Node 22): node --experimental-sqlite --test src/site.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from './index.js';
import { freshDb } from './testdb.mjs';

const go = (path) => worker.fetch(new Request('https://augustineevents.com' + path), {}, {});
const page = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('retired pages redirect to the current ones', async () => {
  for (const [from, to] of [
    ['/services', '/'], ['/services.html', '/'],
    ['/Augustine%20Music%20Packages', '/event-music'], ['/Augustine%20Music%20Packages.html', '/event-music'],
    ['/Augustine%20Wedding%20Rentals%20Catalog.pdf', '/event-rentals'],
  ]) {
    const res = await go(from);
    assert.equal(res.status, 301, from);
    assert.equal(res.headers.get('location'), 'https://augustineevents.com' + to);
  }
  assert.equal((await go('/no-such-page')).status, 404);
  assert.equal((await go('/%E0%A4%A')).status, 404);
});

test('every listed rental can be added to a request, and every button is a real item', () => {
  const listed = freshDb().prepare('SELECT slug FROM items WHERE listed = 1 AND active = 1').all().map((r) => r.slug).sort();
  const buttons = [...page('event-rentals.html').matchAll(/data-item="([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(buttons, listed);
});
