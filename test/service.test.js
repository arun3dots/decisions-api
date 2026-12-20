import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from '../src/server.js';
import { MODEL, QUESTIONS } from '../src/decisions.js';

const seen = [];
const mockClient = {
  decisions: {
    async create(request) {
      seen.push(request);
      return {
        answers: {
          is_floor_plan: { type: 'noul', noul: 0.98, confidence: 0.98 },
          has_multiple_plans: { type: 'noul', noul: 0.07, confidence: 0.93 },
          visual_quality: { type: 'score', score: 1.8, probabilities: { 0: 0.01, 1: 0.18, 2: 0.81 }, confidence: 0.81 },
        },
        usage: { total_input_tokens: 300, total_output_tokens: 0 },
      };
    },
  },
};

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]).toString('base64');
const server = createServer({ client: mockClient, catalog: { configured: false } });
let baseUrl;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function post(body) {
  const response = await fetch(`${baseUrl}/v1/floor-plans/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('forwards a valid image and the three independent questions to Gemini Decisions', async () => {
  const result = await post({ image: { mimeType: 'image/png', data: png } });
  assert.equal(result.status, 200);
  assert.equal(result.body.answers.visual_quality.score, 1.8);
  assert.equal(seen[0].model, MODEL);
  assert.deepEqual(seen[0].questions, QUESTIONS);
  assert.deepEqual(seen[0].input, [{ type: 'image', mime_type: 'image/png', resolution: 'high', data: png }]);
});

test('accepts an HTTPS image URL', async () => {
  const result = await post({ image: { mimeType: 'image/jpeg', url: 'https://example.com/plan.jpg' } });
  assert.equal(result.status, 200);
  assert.equal(seen.at(-1).input[0].uri, 'https://example.com/plan.jpg');
});

test('rejects malformed images before calling Gemini', async () => {
  const calls = seen.length;
  const result = await post({ image: { mimeType: 'image/png', data: 'not-base64' } });
  assert.equal(result.status, 400);
  assert.equal(seen.length, calls);
});

test('rejects non-HTTPS URLs', async () => {
  const result = await post({ image: { mimeType: 'image/jpeg', url: 'http://example.com/plan.jpg' } });
  assert.equal(result.status, 400);
});

test('reports whether the service is configured', async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.deepEqual(await response.json(), { status: 'ok', configured: true, catalogConfigured: false, catalogScope: null });
});
