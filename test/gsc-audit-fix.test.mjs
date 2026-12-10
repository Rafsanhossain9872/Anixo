import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  handleAnimeRoute,
  handleCharacterRoute,
  handleEpisodeRoute,
} from '../functions/_lib/seo-handler.js';

// Minimal HTMLRewriter stub: identity transform (status/headers are
// what these tests assert; meta rewriting is covered live).
globalThis.HTMLRewriter = class {
  on() { return this; }
  transform(response) { return response; }
};

const SHELL = '<!doctype html><html><head><title>TenZora</title>' +
  '<meta name="robots" content="index, follow"></head><body><div id="root"></div></body></html>';

function context({ slug, episode, db }) {
  return {
    request: new Request(`https://tenzora.pages.dev/anime/${slug}`),
    params: episode === undefined ? { slug } : { slug, episode },
    env: db ? { DB: db } : {},
    next: async () => new Response(SHELL, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=UTF-8' },
    }),
    waitUntil() {},
  };
}

// DB stub: slug lookup finds nothing (definitively missing).
const emptyDb = {
  prepare() {
    return { bind() { return this; }, async first() { return null; } };
  },
};
// DB stub: every query throws (transient D1 failure).
const brokenDb = {
  prepare() {
    return { bind() { return this; }, async first() { throw new Error('D1 down'); } };
  },
};

test('unknown anime slug is a real 404', async () => {
  const res = await handleAnimeRoute(context({ slug: 'zzz-fake-slug-99999', db: emptyDb }));
  assert.equal(res.status, 404);
});

test('unknown character slug is a real 404', async () => {
  const res = await handleCharacterRoute(context({ slug: 'zzz-fake-99999', db: emptyDb }));
  assert.equal(res.status, 404);
});

test('unknown anime slug on episode route is a real 404', async () => {
  const res = await handleEpisodeRoute(context({ slug: 'zzz-fake-99999', episode: '1', db: emptyDb }));
  assert.equal(res.status, 404);
});

test('D1 failure fails soft to 200 shell, never 404', async () => {
  const res = await handleAnimeRoute(context({ slug: 'naruto', db: brokenDb }));
  assert.equal(res.status, 200);
});

test('missing DB binding fails soft to 200 shell', async () => {
  const res = await handleAnimeRoute(context({ slug: 'naruto', db: null }));
  assert.equal(res.status, 200);
});

test('numeric anime id unknown to catalog is not 404 (may be new AniList title)', async () => {
  const res = await handleAnimeRoute(context({ slug: '999999', db: emptyDb }));
  assert.equal(res.status, 200);
});

test('numeric character id unknown to catalog is not 404', async () => {
  const res = await handleCharacterRoute(context({ slug: '999999', db: emptyDb }));
  assert.equal(res.status, 200);
});

test('App.jsx wires all six hub routes to HubPage', () => {
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  for (const route of ['/genre/:slug', '/season/:slug', '/format/:slug', '/top-airing', '/trending', '/popular']) {
    assert.ok(app.includes(`path="${route}"`), `missing route ${route}`);
  }
  assert.ok(app.includes("import('./pages/HubPage')"));
});

test('HubPage covers genre/season/format/fixed kinds', () => {
  const hub = readFileSync(new URL('../src/pages/HubPage.jsx', import.meta.url), 'utf8');
  for (const kind of ['"genre"', '"season"', '"format"', 'airing', 'trending', 'popular']) {
    assert.ok(hub.includes(kind), `missing kind ${kind}`);
  }
  assert.ok(!hub.includes("from \"./NotFound\"") && !hub.includes('<NotFound'));
});
