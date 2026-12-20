import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createServer } from '../src/server.js';

test('serves the frontend and scans the catalog through the search API', async () => {
  const catalog = {
    configured: true,
    async list(token) {
      return token
        ? { items: [{ id: 'two', title: 'Plan two', imageUrl: 'https://cdn.example.com/two.png', mimeType: 'image/png' }], nextPageToken: null }
        : { items: [{ id: 'one', title: 'Plan one', imageUrl: 'https://cdn.example.com/one.png', mimeType: 'image/png' }], nextPageToken: 'second' };
    },
  };
  const client = { decisions: { async create(request) {
    const uri = request.input.find((part) => part.type === 'image').uri;
    return { answers: { matches_search: { type: 'noul', noul: uri.includes('two') ? 0.9 : 0.3, confidence: 0.9 } } };
  } } };
  const server = createServer({ catalog, client });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const homepage = await fetch(base);
    assert.equal(homepage.status, 200);
    assert.match(await homepage.text(), /Find the floor plan/);
    const firstPage = await fetch(`${base}/v1/floor-plans`).then((response) => response.json());
    assert.equal(firstPage.items[0].id, 'one');
    const started = await fetch(`${base}/v1/floor-plans/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'readable plans' }),
    });
    assert.equal(started.status, 202);
    const jobId = (await started.json()).id;
    let job;
    for (let attempt = 0; attempt < 20; attempt++) {
      job = await fetch(`${base}/v1/floor-plans/search/${jobId}`).then((response) => response.json());
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(job.status, 'completed');
    assert.equal(job.scanned, 2);
    assert.equal(job.results[0].id, 'two');

    const page1 = await fetch(`${base}/v1/floor-plans/search/${jobId}?page=1&pageSize=1`).then((r) => r.json());
    assert.equal(page1.results.length, 1);
    assert.equal(page1.results[0].id, 'two');
    assert.deepEqual(page1.pagination, { page: 1, pageSize: 1, totalItems: 2, totalPages: 2, hasPrev: false, hasNext: true });

    const page2 = await fetch(`${base}/v1/floor-plans/search/${jobId}?page=2&pageSize=1`).then((r) => r.json());
    assert.equal(page2.results.length, 1);
    assert.equal(page2.results[0].id, 'one');
    assert.deepEqual(page2.pagination, { page: 2, pageSize: 1, totalItems: 2, totalPages: 2, hasPrev: true, hasNext: false });

    const badPage = await fetch(`${base}/v1/floor-plans/search/${jobId}?page=0`);
    assert.equal(badPage.status, 400);
    const conflict = await fetch(`${base}/v1/floor-plans/search/${jobId}?since=0&page=1`);
    assert.equal(conflict.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('public/app.js has valid JS syntax and all referenced element IDs exist in public/index.html', () => {
  execFileSync(process.execPath, ['--check', 'public/app.js']);
  const html = readFileSync('public/index.html', 'utf8');
  const js = readFileSync('public/app.js', 'utf8');
  const ids = [...new Set([...js.matchAll(/\$\('#([^']+)'\)/g)].map((match) => match[1]))];
  const missing = ids.filter((id) => !new RegExp(`id=["']${id}["']`).test(html));
  assert.deepEqual(missing, []);
});
