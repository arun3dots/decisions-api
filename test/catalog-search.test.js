import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatalog } from '../src/catalog.js';
import { createSearchManager } from '../src/search.js';

test('catalog adapter normalizes a paginated GET response', async () => {
  const requested = [];
  const catalog = createCatalog({
    url: 'https://catalog.example.com/floor-plans',
    token: 'test-token',
    async fetchImpl(url, options) {
      requested.push({ url: String(url), headers: options.headers });
      return { ok: true, async json() {
        return requested.length === 1
          ? { data: { items: [{ id: 1, title: 'A1', project: { name: 'Park View' }, image_url: 'https://cdn.example.com/a1.png' }] }, nextCursor: 'next' }
          : { data: { items: [{ id: 2, title: 'B1', image_url: 'https://cdn.example.com/b1.jpg' }] } };
      } };
    },
  });
  const first = await catalog.list(null);
  assert.equal(first.items[0].project, 'Park View');
  assert.equal(first.items[0].mimeType, 'image/png');
  assert.ok(first.nextPageToken);
  const second = await catalog.list(first.nextPageToken);
  assert.equal(second.items[0].id, '2');
  assert.equal(second.nextPageToken, null);
  assert.match(requested[1].url, /cursor=next/);
  assert.equal(requested[0].headers.Authorization, 'Bearer test-token');
});

test('search scans all pages and ranks scored images', async () => {
  let calls = 0;
  const catalog = { async list(pageToken) {
    calls++;
    return pageToken
      ? { items: [{ id: 'b', imageUrl: 'https://cdn.example.com/b.jpg' }], nextPageToken: null }
      : { items: [{ id: 'a', imageUrl: 'https://cdn.example.com/a.jpg' }], nextPageToken: 'second' };
  } };
  const manager = createSearchManager({ catalog, client: {}, match: async (_client, plan) => ({ probability: plan.id === 'b' ? 0.9 : 0.6, confidence: 0.9 }) });
  const started = manager.start('readable plans');
  let result;
  for (let i = 0; i < 20; i++) {
    result = manager.get(started.id);
    if (result.status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(result.status, 'completed');
  assert.equal(result.scanned, 2);
  assert.equal(result.results[0].id, 'b');
  assert.equal(manager.get(started.id, 1).results.length, 1);
  assert.equal(calls, 2);
});
