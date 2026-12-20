import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGruhaCatalog } from '../src/gruha-catalog.js';
import { createServer } from '../src/server.js';

const PROJECT_ID = '4bef0d0e-3496-5fdd-a478-b91fba7d05d2';
const IMAGE_ID = '01a09e9f-521a-7169-b2b0-74639439f95f';
const UNIT_IMAGE_ID = '1493811f-8fa2-4791-95b1-8bdc8b6b53b0';
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);

test('Gruha adapter extracts project and unit floor plans and proxies signed images', async () => {
  const calls = [];
  const catalog = createGruhaCatalog({
    projectId: PROJECT_ID,
    async fetchImpl(url, options) {
      calls.push({ url: String(url), headers: options.headers });
      if (String(url).includes('/api/public/projects/')) {
        return { ok: true, async json() { return {
          project: {
            project_name: 'AXIS OAKLYN',
            floor_plan_images: [{ project_image_id: IMAGE_ID, content_type: 'image/png', signed_url: '/api/public/images?t=project' }],
          },
          unit_types: [{ unit_type_name: '3 BHK', floor_plan_media: { floor_plan_image_id: UNIT_IMAGE_ID, floor_plan_image_signed_url: '/api/public/images?t=unit' } }],
        }; } };
      }
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png' }), async arrayBuffer() { return png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength); } };
    },
  });
  const page = await catalog.list(null);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].imageUrl, `/v1/floor-plans/images/${IMAGE_ID}`);
  assert.equal(page.items[1].title, '3 BHK');
  const image = await catalog.getImage(IMAGE_ID);
  assert.deepEqual(image.bytes, png);
  assert.equal(calls[1].headers.origin, 'https://beta.app.gruha.ai');

  const seen = [];
  const client = { decisions: { async create(request) {
    seen.push(request);
    return { answers: { matches_search: { type: 'noul', noul: 0.9, confidence: 0.9 } } };
  } } };
  const server = createServer({ catalog, client });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const preview = await fetch(`${base}${page.items[0].imageUrl}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'image/png');
    const started = await fetch(`${base}/v1/floor-plans/search`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'clear plan' }) });
    const id = (await started.json()).id;
    let job;
    for (let i = 0; i < 20; i++) {
      job = await fetch(`${base}/v1/floor-plans/search/${id}`).then((response) => response.json());
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(job.status, 'completed');
    assert.equal(job.scanned, 2);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].input[1].data, png.toString('base64'));
    assert.equal(seen[0].input[1].uri, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
