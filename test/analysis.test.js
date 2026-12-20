import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnalysisManager, formatAnalysisCsv } from '../src/analysis.js';
import { createServer } from '../src/server.js';

test('analysis manager evaluates catalog items, tracks tokens, and exports CSV/JSON via server', async () => {
  const catalog = {
    configured: true,
    scope: 'Test catalog',
    async list(token) {
      return token
        ? {
            items: [
              {
                id: '22222222-2222-2222-2222-222222222222',
                title: 'payment-plan.png',
                project: 'Project A',
                sourceType: 'pdf-page',
                sourceFile: 'payment.pdf',
                pageNumber: 1,
                imageUrl: '/v1/floor-plans/images/22222222-2222-2222-2222-222222222222',
                mimeType: 'image/png',
              },
            ],
            nextPageToken: null,
          }
        : {
            items: [
              {
                id: '11111111-1111-1111-1111-111111111111',
                title: 'unit-3bhk.png',
                project: 'Project A',
                sourceType: 'image',
                sourceFile: 'unit-3bhk.png',
                pageNumber: null,
                imageUrl: '/v1/floor-plans/images/11111111-1111-1111-1111-111111111111',
                mimeType: 'image/png',
              },
            ],
            nextPageToken: 'p2',
          };
    },
    async getImage() {
      return { bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), mimeType: 'image/png' };
    },
  };

  let callCount = 0;
  const mockClient = {
    decisions: {
      async create() {
        const index = callCount++;
        const isPlan = index === 0 ? 0.96 : 0.04;
        return {
          answers: {
            is_floor_plan: { type: 'noul', noul: isPlan, confidence: 0.95 },
            has_multiple_plans: { type: 'noul', noul: 0.1, confidence: 0.9 },
            visual_quality: {
              type: 'score',
              score: index === 0 ? 1.85 : 1.2,
              probabilities: { 0: 0.02, 1: 0.13, 2: 0.85 },
              confidence: 0.85,
            },
          },
          usage: { total_input_tokens: 250, total_output_tokens: 0 },
        };
      },
    },
  };

  const server = createServer({ catalog, client: mockClient });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const started = await fetch(`${base}/v1/floor-plans/analyze-catalog`, { method: 'POST' });
    assert.equal(started.status, 202);
    const { id } = await started.json();

    let job;
    for (let i = 0; i < 20; i++) {
      job = await fetch(`${base}/v1/floor-plans/analyze-catalog/${id}`).then((r) => r.json());
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(job.status, 'completed');
    assert.equal(job.scanned, 2);
    assert.equal(job.totalInputTokens, 500);
    assert.equal(job.results.length, 2);

    const floorPlans = job.results.filter((r) => r.isFloorPlan >= 0.5);
    const nonFloorPlans = job.results.filter((r) => r.isFloorPlan < 0.5);
    assert.equal(floorPlans.length, 1);
    assert.equal(nonFloorPlans.length, 1);

    const incremental = await fetch(`${base}/v1/floor-plans/analyze-catalog/${id}?since=1`).then((r) => r.json());
    assert.equal(incremental.results.length, 1);

    const page1 = await fetch(`${base}/v1/floor-plans/analyze-catalog/${id}?page=1&pageSize=1`).then((r) => r.json());
    assert.equal(page1.results.length, 1);
    assert.equal(page1.results[0].id, '11111111-1111-1111-1111-111111111111');
    assert.deepEqual(page1.pagination, { page: 1, pageSize: 1, totalItems: 2, totalPages: 2, hasPrev: false, hasNext: true });

    const page2 = await fetch(`${base}/v1/floor-plans/analyze-catalog/${id}?page=2&pageSize=1`).then((r) => r.json());
    assert.equal(page2.results.length, 1);
    assert.equal(page2.results[0].id, '22222222-2222-2222-2222-222222222222');
    assert.deepEqual(page2.pagination, { page: 2, pageSize: 1, totalItems: 2, totalPages: 2, hasPrev: true, hasNext: false });

    const badSize = await fetch(`${base}/v1/floor-plans/analyze-catalog/${id}?pageSize=999`);
    assert.equal(badSize.status, 400);
    const conflict = await fetch(`${base}/v1/floor-plans/analyze-catalog/${id}?since=0&pageSize=1`);
    assert.equal(conflict.status, 400);

    const csvRes = await fetch(`${base}/v1/floor-plans/analyze-catalog/${id}?format=csv`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type'), /text\/csv/);
    const csvText = await csvRes.text();
    assert.match(csvText, /is_floor_plan,is_floor_plan_confidence/);
    assert.match(csvText, /unit-3bhk\.png/);
    assert.match(csvText, /payment-plan\.png/);

    const jsonRes = await fetch(`${base}/v1/floor-plans/analyze-catalog/${id}?format=json`);
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get('content-disposition'), /floor-plan-analysis-/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('createAnalysisManager supports cancelling a running job and formatAnalysisCsv escapes quotes', () => {
  const manager = createAnalysisManager({
    catalog: { configured: true, async list() { return { items: [], nextPageToken: null }; } },
    client: {},
  });
  const started = manager.start();
  const cancelled = manager.cancel(started.id);
  assert.equal(cancelled.status, 'cancelled');

  const csv = formatAnalysisCsv([
    {
      id: '1',
      project: 'Proj, "A"',
      title: 'Title',
      isFloorPlan: 0.9,
      isFloorPlanConfidence: 0.9,
      hasMultiplePlans: 0.1,
      hasMultiplePlansConfidence: 0.9,
      visualQualityScore: 1.7,
      visualQualityLabel: 'Clear',
      visualQualityConfidence: 0.8,
      usage: { total_input_tokens: 100 },
    },
  ]);
  assert.match(csv, /"Proj, ""A"""/);
});
