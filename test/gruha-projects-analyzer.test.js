import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  classifyOpsVerdict,
  createProjectsAnalyzer,
  fetchGruhaProjectImages,
  fetchGruhaProjects,
  loadProjectListFromFile,
  parseRateLimitHeader,
  PROJECT_CSV_HEADERS,
} from '../src/gruha-projects-analyzer.js';
import { createServer } from '../src/server.js';

const PROJECT_1 = '984dada2-3556-5b84-a381-348bc87760a3';
const PROJECT_2 = 'dbed64bc-8be0-50ff-b63d-ca62320070e8';
const IMG_1 = '01a09e9f-47b0-7eeb-91be-3a8614af6a33';
const IMG_2 = '01a09e9f-47b1-7ac6-ad37-40f3d493082b';
const IMG_3 = '01a09e9f-47b1-7ac6-ad37-40f3d493083c';
const IMG_4 = '01a09e9f-47b1-7ac6-ad37-40f3d493084d';
const PDF_1 = '01a10fc1-cde7-75a8-a004-3e66f4436bcc';

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]);

function createMockFetch() {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: options.headers ?? {} });

    if (u.includes('/api/public/projects/listing')) {
      const parsed = new URL(u);
      const tier = parsed.searchParams.get('tier') ?? 'gold';
      const page = Number(parsed.searchParams.get('page') ?? 1);
      const counts = { gold_count: 2, silver_count: 0, copper_count: 0, pre_launch_count: 0 };
      if (tier === 'gold' && page === 1) {
        return {
          ok: true,
          async json() {
            return {
              tier: 'gold',
              items: [{ project_id: PROJECT_1, project_name: 'Century Kindle Phase 1', slug: 'century-kindle-phase-1' }],
              meta: { page: 1, pageSize: 50, total: 2, total_pages: 2, has_more: true, counts },
            };
          },
        };
      }
      if (tier === 'gold' && page === 2) {
        return {
          ok: true,
          async json() {
            return {
              tier: 'gold',
              items: [{ project_id: PROJECT_2, project_name: 'Project Two', slug: 'project-two' }],
              meta: { page: 2, pageSize: 50, total: 2, total_pages: 2, has_more: false, counts },
            };
          },
        };
      }
      return {
        ok: true,
        async json() {
          return {
            tier,
            items: [],
            meta: { page, pageSize: 50, total: 0, total_pages: 1, has_more: false, counts },
          };
        },
      };
    }

    if (u.includes(`/api/public/projects/${PROJECT_1}`)) {
      return {
        ok: true,
        async json() {
          return {
            project: {
              project_name: 'Century Kindle Phase 1',
              project_images: [
                {
                  project_image_id: IMG_1,
                  document_id: 'doc-1',
                  image_type: 'master_plan',
                  source: 'brochure_extract',
                  content_type: 'image/png',
                  signed_url: '/api/public/images?t=img1',
                },
                {
                  project_image_id: PDF_1,
                  document_id: 'doc-pdf',
                  image_type: 'rera_certificate',
                  source: 'rera_sync',
                  content_type: 'application/pdf',
                  signed_url: '/api/public/images?t=pdf1',
                },
              ],
            },
          };
        },
      };
    }

    if (u.includes(`/api/public/projects/${PROJECT_2}`)) {
      return {
        ok: true,
        async json() {
          return {
            project: {
              marketing_name: 'Project Two',
              project_images: [
                {
                  project_image_id: IMG_2,
                  document_id: 'doc-2',
                  image_type: 'exterior_render',
                  source: 'brochure_extract',
                  content_type: 'image/png',
                  presigned_url: '/api/public/images?t=img2',
                },
              ],
            },
          };
        },
      };
    }

    if (u.includes('/api/public/images')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        async arrayBuffer() {
          return PNG_BYTES.buffer.slice(PNG_BYTES.byteOffset, PNG_BYTES.byteOffset + PNG_BYTES.byteLength);
        },
      };
    }

    return { ok: false, status: 404 };
  };

  return { fetchImpl, calls };
}

test('fetchGruhaProjects paginates all tiers and fetchGruhaProjectImages extracts project_images while skipping PDFs', async () => {
  const { fetchImpl, calls } = createMockFetch();
  const { projects, meta } = await fetchGruhaProjects({ origin: 'https://beta.app.gruha.ai', fetchImpl });
  assert.equal(projects.length, 2);
  assert.equal(projects[0].projectId, PROJECT_1);
  assert.equal(projects[1].projectId, PROJECT_2);
  assert.equal(meta.gold_count, 2);

  // Verify maxNeeded stops early on page 1 without fetching extra pages/tiers
  const limitedCalls = createMockFetch();
  const limited = await fetchGruhaProjects({ origin: 'https://beta.app.gruha.ai', maxNeeded: 1, fetchImpl: limitedCalls.fetchImpl });
  assert.equal(limited.projects.length, 1);
  assert.equal(limitedCalls.calls.length, 1);

  const detail = await fetchGruhaProjectImages(PROJECT_1, {
    origin: 'https://beta.app.gruha.ai',
    cookie: 'session=abc123',
    fetchImpl,
  });
  assert.equal(detail.projectName, 'Century Kindle Phase 1');
  assert.equal(detail.images.length, 1);
  assert.equal(detail.skippedNonImages, 1);
  assert.equal(detail.images[0].imageId, IMG_1);
  assert.equal(detail.images[0].imageType, 'master_plan');
  assert.equal(calls.at(-1).headers.Cookie, 'session=abc123');
});

test('fetchGruhaProjectImages also extracts floor_plan_images and unit_types[].floor_plan_media with deduplication', async () => {
  const detail = await fetchGruhaProjectImages(PROJECT_1, {
    origin: 'https://beta.app.gruha.ai',
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          project: {
            project_name: 'Floor Plan Project',
            project_images: [
              { project_image_id: IMG_1, image_type: 'master_plan', content_type: 'image/png', signed_url: '/api/public/images?t=1' },
            ],
            floor_plan_images: [
              { project_image_id: IMG_1, content_type: 'image/png', signed_url: '/api/public/images?t=dup' },
              { project_image_id: IMG_3, content_type: 'image/jpeg', signed_url: '/api/public/images?t=3' },
            ],
          },
          unit_types: [
            { floor_plan_media: { floor_plan_image_id: IMG_4, floor_plan_image_signed_url: '/api/public/images?t=4', floor_plan_image_content_type: 'image/png' } },
          ],
        };
      },
    }),
  });
  assert.equal(detail.images.length, 3);
  assert.deepEqual(detail.images.map((i) => i.imageId), [IMG_1, IMG_3, IMG_4]);
  assert.equal(detail.images[1].source, 'floor_plan_images');
  assert.equal(detail.images[2].imageType, 'unit_floor_plan');
});

test('projects analyzer iterates projects, writes CSV with project_id & image_id, and serves paginated API & images', async () => {
  const reportsDir = await mkdtemp(path.join(os.tmpdir(), 'gruha-projects-test-'));
  const { fetchImpl, calls } = createMockFetch();
  let decisionIndex = 0;

  const mockClient = {
    decisions: {
      async create(request) {
        const idx = decisionIndex++;
        assert.equal(request.input[1].type, 'image');
        return {
          answers: {
            is_floor_plan: { type: 'noul', noul: idx === 0 ? 0.95 : 0.08, confidence: 0.92 },
            clear_single_image: { type: 'noul', noul: idx === 0 ? 0.92 : 0.25, confidence: 0.9 },
            multiple_plans_combined: { type: 'noul', noul: idx === 0 ? 0.05 : 0.82, confidence: 0.88 },
            poor_quality: { type: 'noul', noul: idx === 0 ? 0.06 : 0.78, confidence: 0.85 },
            visual_quality: {
              type: 'score',
              score: idx === 0 ? 1.85 : 0.55,
              probabilities: { 0: 0.1, 1: 0.2, 2: 0.7 },
              confidence: 0.8,
            },
          },
          usage: { total_input_tokens: 300, total_output_tokens: 0 },
        };
      },
    },
  };

  const analyzer = createProjectsAnalyzer({
    origin: 'https://beta.app.gruha.ai',
    client: mockClient,
    fetchImpl,
    reportsDir,
    concurrency: 2,
    requestDelayMs: 0,
    cookie: '',
    verbose: false,
  });
  const server = createServer({
    client: mockClient,
    catalog: { configured: false },
    projectsAnalyzer: analyzer,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const startRes = await fetch(`${base}/v1/projects/analyze-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 202);
    const { id } = await startRes.json();

    let job;
    for (let i = 0; i < 30; i++) {
      job = await fetch(`${base}/v1/projects/analyze-all/${id}`).then((r) => r.json());
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(job.status, 'completed');
    assert.equal(job.projectsTotal, 2);
    assert.equal(job.projectsCompleted, 2);
    assert.equal(job.imagesDiscovered, 2);
    assert.equal(job.imagesScanned, 2);
    assert.equal(job.skippedNonImages, 1);
    assert.equal(job.totalInputTokens, 600);
    assert.equal(job.results.length, 2);

    const imgCall = calls.find((c) => c.url.includes('/api/public/images'));
    assert.equal(imgCall.headers.origin, 'https://beta.app.gruha.ai');
    assert.equal(imgCall.headers.Cookie, undefined);
    assert.equal(job.results[0].qualityVerdict, 'GOOD_QUALITY');
    assert.equal(job.results[0].opsCategory, 'FLOOR_PLAN_GOOD_SINGLE');
    assert.equal(job.results[1].qualityVerdict, 'BAD_QUALITY');
    assert.equal(job.results[1].opsCategory, 'NOT_FLOOR_PLAN');

    // Verify incremental CSV written on disk includes project_id, image_id, and ops decision columns
    const diskCsv = await readFile(job.csvPath, 'utf8');
    assert.match(diskCsv, /^project_id,project_name,tier,image_id,.*is_floor_plan.*quality_verdict,ops_category/);
    assert.match(diskCsv, new RegExp(`${PROJECT_1}.*${IMG_1}.*master_plan.*FLOOR_PLAN_GOOD_SINGLE`));
    assert.match(diskCsv, new RegExp(`${PROJECT_2}.*${IMG_2}.*exterior_render.*NOT_FLOOR_PLAN`));

    // Verify ?since=, ?page=&pageSize=, ?format=csv, and /v1/projects/images/:id
    const sinceRes = await fetch(`${base}/v1/projects/analyze-all/${id}?since=1`).then((r) => r.json());
    assert.equal(sinceRes.results.length, 1);

    const page1 = await fetch(`${base}/v1/projects/analyze-all/${id}?page=1&pageSize=1`).then((r) => r.json());
    assert.equal(page1.results.length, 1);
    assert.deepEqual(page1.pagination, {
      page: 1,
      pageSize: 1,
      totalItems: 2,
      totalPages: 2,
      hasPrev: false,
      hasNext: true,
    });

    const csvRes = await fetch(`${base}/v1/projects/analyze-all/${id}?format=csv`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type'), /text\/csv/);
    assert.match(await csvRes.text(), new RegExp(IMG_1));

    const previewRes = await fetch(`${base}/v1/projects/images/${IMG_1}`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get('content-type'), 'image/png');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(reportsDir, { recursive: true, force: true });
  }
});

test('checkpoint and resume skips completed (project_id, image_id) pairs, retries failures, and validates resumeCsv', async () => {
  const reportsDir = await mkdtemp(path.join(os.tmpdir(), 'gruha-resume-test-'));
  const { fetchImpl } = createMockFetch();
  const scoredCalls = [];
  let failImg2 = true;

  const mockClient = {
    decisions: {
      async create(request) {
        const text = request.input[0]?.text ?? '';
        scoredCalls.push(text);
        if (failImg2 && text.includes('Project Two')) {
          const error = new Error('Simulated failure on IMG_2');
          error.status = 400;
          throw error;
        }
        return {
          answers: {
            is_floor_plan: { type: 'noul', noul: 0.9, confidence: 0.9 },
            clear_single_image: { type: 'noul', noul: 0.91, confidence: 0.9 },
            multiple_plans_combined: { type: 'noul', noul: 0.08, confidence: 0.9 },
            poor_quality: { type: 'noul', noul: 0.05, confidence: 0.9 },
            visual_quality: { type: 'score', score: 1.8, probabilities: { 0: 0.05, 1: 0.15, 2: 0.8 }, confidence: 0.8 },
          },
          usage: { total_input_tokens: 250, total_output_tokens: 0 },
        };
      },
    },
  };

  const analyzer = createProjectsAnalyzer({
    origin: 'https://beta.app.gruha.ai',
    client: mockClient,
    fetchImpl,
    reportsDir,
    concurrency: 1,
    requestDelayMs: 0,
    verbose: false,
  });
  const server = createServer({
    client: mockClient,
    catalog: { configured: false },
    projectsAnalyzer: analyzer,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const base = `http://127.0.0.1:${server.address().port}`;

    // Run 1: IMG_1 succeeds, IMG_2 fails
    const start1 = await fetch(`${base}/v1/projects/analyze-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }).then((r) => r.json());

    let job1;
    for (let i = 0; i < 30; i++) {
      job1 = await fetch(`${base}/v1/projects/analyze-all/${start1.id}`).then((r) => r.json());
      if (job1.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(job1.status, 'completed');
    assert.equal(job1.imagesScanned, 2);
    assert.equal(job1.imagesFailed, 1);
    assert.equal(scoredCalls.length, 2);

    // Check /v1/projects/reports lists the generated CSV
    const reportsList = await fetch(`${base}/v1/projects/reports`).then((r) => r.json());
    assert.equal(reportsList.reports.length, 1);
    assert.equal(reportsList.reports[0].fileName, job1.csvFileName);

    // Reject path traversal in resumeCsv
    const badResume = await fetch(`${base}/v1/projects/analyze-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resumeCsv: '../evil.csv' }),
    });
    assert.equal(badResume.status, 400);

    // Run 2: Resume the same CSV with IMG_2 fixed -> IMG_1 skipped, IMG_2 retried & succeeds
    failImg2 = false;
    scoredCalls.length = 0;
    const start2Res = await fetch(`${base}/v1/projects/analyze-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resumeCsv: job1.csvFileName }),
    });
    assert.equal(start2Res.status, 202);
    const start2 = await start2Res.json();

    let job2;
    for (let i = 0; i < 30; i++) {
      job2 = await fetch(`${base}/v1/projects/analyze-all/${start2.id}`).then((r) => r.json());
      if (job2.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(job2.status, 'completed');
    assert.equal(job2.resumedFromCsv, true);
    assert.equal(job2.imagesSkippedCached, 1);
    assert.equal(job2.imagesFailed, 0);
    assert.equal(job2.results.length, 2);
    assert.equal(scoredCalls.length, 1);
    assert.match(scoredCalls[0], /Project Two/);

    // Ensure CSV header appears only once and both ok rows exist
    const csvText = await readFile(job1.csvPath, 'utf8');
    const headerMatches = csvText.match(/^project_id,project_name,/gm);
    assert.equal(headerMatches.length, 1);

    // Test loadProjectListFromFile for both CSV and JSON inputs
    const csvInput = path.join(reportsDir, 'ids.csv');
    await writeFile(csvInput, `project_id,project_name,tier\n${PROJECT_1},"Kindle, Phase 1",gold\n${PROJECT_1},Duplicate,gold\n`, 'utf8');
    const fromCsv = await loadProjectListFromFile(csvInput);
    assert.equal(fromCsv.length, 1);
    assert.equal(fromCsv[0].projectName, 'Kindle, Phase 1');

    const jsonInput = path.join(reportsDir, 'ids.json');
    await writeFile(jsonInput, JSON.stringify([{ project_id: PROJECT_2, project_name: 'Two', tier: 'copper' }]), 'utf8');
    const fromJson = await loadProjectListFromFile(jsonInput);
    assert.equal(fromJson.length, 1);
    assert.equal(fromJson[0].projectId, PROJECT_2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(reportsDir, { recursive: true, force: true });
  }
});

test('fails fast on HTTP 402 billing errors without scanning remaining projects', async () => {
  const reportsDir = await mkdtemp(path.join(os.tmpdir(), 'gruha-402-test-'));
  const { fetchImpl, calls } = createMockFetch();

  const mockClient = {
    decisions: {
      async create() {
        const error = new Error('402 Payment Required');
        error.status = 402;
        error.body = JSON.stringify({
          error: {
            message: 'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.',
            code: 'payment_required',
          },
        });
        throw error;
      },
    },
  };

  const analyzer = createProjectsAnalyzer({
    origin: 'https://beta.app.gruha.ai',
    client: mockClient,
    fetchImpl,
    reportsDir,
    concurrency: 1,
    requestDelayMs: 0,
    verbose: false,
  });

  try {
    const started = analyzer.start();
    let job;
    for (let i = 0; i < 30; i++) {
      job = analyzer.get(started.id);
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(job.status, 'failed');
    assert.match(job.error, /HTTP 402: Your prepayment credits are depleted/);
    assert.equal(calls.some((c) => c.url.includes(PROJECT_2)), false);
  } finally {
    await rm(reportsDir, { recursive: true, force: true });
  }
});

test('resume skips completed projects with zero detail API calls and retries HTTP 429 responses', async () => {
  const reportsDir = await mkdtemp(path.join(os.tmpdir(), 'gruha-skip-429-test-'));
  const { fetchImpl: baseFetch, calls } = createMockFetch();
  let detail429Injected = false;

  const fetchImpl = async (url, options) => {
    const u = String(url);
    if (u.includes(`/api/public/projects/${PROJECT_2}`) && !detail429Injected) {
      detail429Injected = true;
      calls.push({ url: u, headers: options?.headers ?? {} });
      return {
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '1' }),
      };
    }
    return baseFetch(url, options);
  };

  const mockClient = {
    decisions: {
      async create() {
        return {
          answers: {
            is_floor_plan: { type: 'noul', noul: 0.9, confidence: 0.9 },
            clear_single_image: { type: 'noul', noul: 0.9, confidence: 0.9 },
            multiple_plans_combined: { type: 'noul', noul: 0.1, confidence: 0.9 },
            poor_quality: { type: 'noul', noul: 0.05, confidence: 0.9 },
            visual_quality: { type: 'score', score: 1.8, probabilities: { 0: 0.05, 1: 0.15, 2: 0.8 }, confidence: 0.8 },
          },
          usage: { total_input_tokens: 200, total_output_tokens: 0 },
        };
      },
    },
  };

  const csvPath = path.join(reportsDir, 'checkpoint.csv');
  await writeFile(
    csvPath,
    [
      'project_id,project_name,tier,image_id,document_id,image_type,source,content_type,clear_single_image,clear_single_image_prob,multiple_plans_combined,multiple_plans_combined_prob,poor_quality,poor_quality_prob,visual_quality_score,visual_quality_label,input_tokens,status,error',
      `${PROJECT_1},Century Kindle Phase 1,gold,${IMG_1},doc-1,master_plan,brochure_extract,image/png,true,0.9,false,0.1,false,0.05,1.8,Clear,200,ok,`,
      `${PROJECT_2},Project Two,gold,${IMG_2},doc-2,exterior_render,brochure_extract,image/png,true,0.9,false,0.1,false,0.05,1.8,Clear,200,ok,`,
    ].join('\r\n') + '\r\n',
    'utf8',
  );

  const analyzer = createProjectsAnalyzer({
    origin: 'https://beta.app.gruha.ai',
    client: mockClient,
    fetchImpl,
    reportsDir,
    concurrency: 1,
    requestDelayMs: 0,
    verbose: false,
  });

  try {
    const started = analyzer.start({ resumeCsvPath: csvPath });
    let job;
    for (let i = 0; i < 80; i++) {
      job = analyzer.get(started.id);
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    assert.equal(job.status, 'completed');
    assert.equal(job.projectsSkippedCached, 1);
    assert.equal(job.projectsCompleted, 2);
    assert.equal(job.projectsFailed, 0);
    assert.equal(calls.some((c) => c.url.includes(`/api/public/projects/${PROJECT_1}`)), false);
    assert.equal(calls.filter((c) => c.url.includes(`/api/public/projects/${PROJECT_2}`)).length, 2);

    // Resuming legacy 19-column checkpoint upgrades CSV header to include new ops columns
    const upgradedHeader = (await readFile(csvPath, 'utf8')).split(/\r?\n/)[0];
    assert.equal(upgradedHeader, PROJECT_CSV_HEADERS.join(','));
  } finally {
    await rm(reportsDir, { recursive: true, force: true });
  }
});

test('classifyOpsVerdict categorizes floor plans and quality buckets, and long 429 Retry-After fails fast', async () => {
  assert.deepEqual(
    classifyOpsVerdict({ isFloorPlan: true, clearSingleImage: true, multiplePlansCombined: false, poorQuality: false, poorQualityProb: 0.1, visualQualityScore: 1.7 }),
    { qualityVerdict: 'GOOD_QUALITY', opsCategory: 'FLOOR_PLAN_GOOD_SINGLE' },
  );
  assert.deepEqual(
    classifyOpsVerdict({ isFloorPlan: true, clearSingleImage: false, multiplePlansCombined: true, poorQuality: false, poorQualityProb: 0.1, visualQualityScore: 1.6 }),
    { qualityVerdict: 'GOOD_QUALITY', opsCategory: 'FLOOR_PLAN_MULTIPLE_COMBINED' },
  );
  assert.deepEqual(
    classifyOpsVerdict({ isFloorPlan: true, clearSingleImage: true, multiplePlansCombined: false, poorQuality: true, poorQualityProb: 0.8, visualQualityScore: 0.4 }),
    { qualityVerdict: 'BAD_QUALITY', opsCategory: 'FLOOR_PLAN_BAD_QUALITY' },
  );
  assert.deepEqual(
    classifyOpsVerdict({ isFloorPlan: false, clearSingleImage: true, multiplePlansCombined: false, poorQuality: false, poorQualityProb: 0.1, visualQualityScore: 1.8 }),
    { qualityVerdict: 'GOOD_QUALITY', opsCategory: 'NOT_FLOOR_PLAN' },
  );
  // Partially readable scores (< 1.5) must never be classified as GOOD_QUALITY
  assert.deepEqual(
    classifyOpsVerdict({ isFloorPlan: true, clearSingleImage: true, multiplePlansCombined: false, poorQuality: false, poorQualityProb: 0.1, visualQualityScore: 1.4 }),
    { qualityVerdict: 'NEEDS_REVIEW', opsCategory: 'FLOOR_PLAN_NEEDS_REVIEW' },
  );
  // Clear boundary (>= 1.5) with low poorQualityProb yields GOOD_QUALITY
  assert.deepEqual(
    classifyOpsVerdict({ isFloorPlan: true, clearSingleImage: true, multiplePlansCombined: false, poorQuality: false, poorQualityProb: 0.1, visualQualityScore: 1.5 }),
    { qualityVerdict: 'GOOD_QUALITY', opsCategory: 'FLOOR_PLAN_GOOD_SINGLE' },
  );
  // Unusable (< 0.75) yields BAD_QUALITY even if binary poorQuality flag is false
  assert.deepEqual(
    classifyOpsVerdict({ isFloorPlan: true, clearSingleImage: true, multiplePlansCombined: false, poorQuality: false, poorQualityProb: 0.1, visualQualityScore: 0.74 }),
    { qualityVerdict: 'BAD_QUALITY', opsCategory: 'FLOOR_PLAN_BAD_QUALITY' },
  );

  assert.deepEqual(parseRateLimitHeader('limit=1200, remaining=1198, reset=3598'), {
    limit: 1200,
    remaining: 1198,
    resetSeconds: 3598,
  });
  assert.equal(parseRateLimitHeader('invalid'), null);

  const reportsDir = await mkdtemp(path.join(os.tmpdir(), 'gruha-long-429-test-'));
  const { fetchImpl: baseFetch } = createMockFetch();
  let detailCalls = 0;
  const analyzer = createProjectsAnalyzer({
    origin: 'https://beta.app.gruha.ai',
    cookie: 'session=cookie-val',
    client: { decisions: { async create() { throw new Error('Should not call Gemini'); } } },
    fetchImpl: async (url, options) => {
      const u = String(url);
      assert.equal(options.headers.Cookie, 'session=cookie-val');
      if (u.includes('/api/public/projects/') && !u.includes('/listing')) {
        detailCalls++;
        return { ok: false, status: 429, headers: new Headers({ 'retry-after': '2517' }) };
      }
      return baseFetch(url, options);
    },
    reportsDir,
    requestDelayMs: 0,
    verbose: false,
  });

  try {
    const started = analyzer.start();
    let job;
    for (let i = 0; i < 30; i++) {
      job = analyzer.get(started.id);
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(job.status, 'failed');
    assert.equal(detailCalls, 1);
    assert.match(job.error, /Retry-After: 2517s/);
  } finally {
    await rm(reportsDir, { recursive: true, force: true });
  }
});

test('polygon floor-plans endpoint filters has_polygon=true, ignores non-floor-plans, tracks good projects, and resumes zero-plan rows', async () => {
  const reportsDir = await mkdtemp(path.join(os.tmpdir(), 'gruha-polygon-fp-test-'));
  const PROJECT_A = PROJECT_1;
  const PROJECT_B = PROJECT_2;
  const PROJECT_C = '3bd51f27-35ef-5a2b-bfec-052d511cedf2';
  const FP_IMG = IMG_1;
  const AMENITY_IMG = IMG_2;
  const RENDER_IMG = IMG_3;

  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    calls.push(u);

    if (u.includes('/api/public/projects/listing')) {
      const parsed = new URL(u);
      const tier = parsed.searchParams.get('tier');
      if (tier === 'gold') {
        return {
          ok: true,
          async json() {
            return {
              tier: 'gold',
              items: [
                { project_id: PROJECT_A, project_name: 'Polygon With Good Plan', has_polygon: true, slug: 'poly-a' },
                { project_id: PROJECT_B, project_name: 'No Polygon Project', has_polygon: false, slug: 'no-poly-b' },
                { project_id: PROJECT_C, project_name: 'Polygon Empty Plans', has_polygon: true, slug: 'poly-c' },
              ],
              meta: { page: 1, pageSize: 50, total: 3, total_pages: 1, has_more: false },
            };
          },
        };
      }
      return {
        ok: true,
        async json() {
          return { tier, items: [], meta: { page: 1, pageSize: 50, total: 0, total_pages: 1, has_more: false } };
        },
      };
    }

    if (u.includes(`/api/public/projects/${PROJECT_A}`)) {
      return {
        ok: true,
        headers: new Headers({ ratelimit: 'limit=1200, remaining=1199, reset=3500' }),
        async json() {
          return {
            meta: { has_polygon: true },
            project: {
              project_name: 'Polygon With Good Plan',
              project_images: [
                { project_image_id: AMENITY_IMG, image_type: 'amenity', source: 'brochure_extract', content_type: 'image/png', signed_url: '/api/public/images?t=amenity' },
                { project_image_id: RENDER_IMG, image_type: 'exterior_render', source: 'brochure_extract', content_type: 'image/png', signed_url: '/api/public/images?t=render' },
              ],
              floor_plan_images: [
                { project_image_id: FP_IMG, image_type: 'floor_plan', source: 'brochure_extract', content_type: 'image/png', signed_url: '/api/public/images?t=fp1' },
              ],
            },
            unit_types: [],
          };
        },
      };
    }

    if (u.includes(`/api/public/projects/${PROJECT_C}`)) {
      return {
        ok: true,
        headers: new Headers({ ratelimit: 'limit=1200, remaining=1198, reset=3499' }),
        async json() {
          return {
            meta: { has_polygon: true },
            project: {
              project_name: 'Polygon Empty Plans',
              project_images: [
                { project_image_id: AMENITY_IMG, image_type: 'amenity', source: 'brochure_extract', content_type: 'image/png', signed_url: '/api/public/images?t=amenity2' },
              ],
              floor_plan_images: [],
            },
            unit_types: [],
          };
        },
      };
    }

    if (u.includes('/api/public/images?t=fp1')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        async arrayBuffer() {
          return PNG_BYTES.buffer.slice(PNG_BYTES.byteOffset, PNG_BYTES.byteOffset + PNG_BYTES.byteLength);
        },
      };
    }

    throw new Error(`Unexpected fetch URL: ${u} (${JSON.stringify(options)})`);
  };

  let scoredCount = 0;
  const mockClient = {
    decisions: {
      async create() {
        scoredCount++;
        return {
          answers: {
            is_floor_plan: { type: 'noul', noul: 0.96, confidence: 0.95 },
            clear_single_image: { type: 'noul', noul: 0.93, confidence: 0.92 },
            multiple_plans_combined: { type: 'noul', noul: 0.04, confidence: 0.9 },
            poor_quality: { type: 'noul', noul: 0.05, confidence: 0.91 },
            visual_quality: { type: 'score', score: 1.75, probabilities: { 0: 0.05, 1: 0.15, 2: 0.8 }, confidence: 0.85 },
          },
          usage: { total_input_tokens: 400, total_output_tokens: 0 },
        };
      },
    },
  };

  const analyzer = createProjectsAnalyzer({
    origin: 'https://beta.app.gruha.ai',
    client: mockClient,
    fetchImpl,
    reportsDir,
    concurrency: 1,
    requestDelayMs: 0,
    cookie: '',
    verbose: false,
  });
  const server = createServer({
    client: mockClient,
    catalog: { configured: false },
    projectsAnalyzer: analyzer,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const startRes = await fetch(`${base}/v1/projects/analyze-polygon-floor-plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 202);
    const { id } = await startRes.json();

    let job;
    for (let i = 0; i < 40; i++) {
      job = await fetch(`${base}/v1/projects/analyze-all/${id}`).then((r) => r.json());
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(job.status, 'completed');
    assert.equal(job.mode, 'polygon_floor_plans');
    assert.equal(job.onlyWithPolygon, true);
    assert.equal(job.floorPlansOnly, true);
    assert.match(job.csvFileName, /^polygon-floor-plans-/);
    assert.equal(job.projectsTotal, 2);
    assert.equal(job.projectsCompleted, 2);
    assert.equal(job.projectsSkippedNoPolygon, 1);
    assert.equal(job.imagesScanned, 1);
    assert.equal(scoredCount, 1);
    assert.equal(job.projectSummary.projectsWithGoodFloorPlans, 1);
    assert.equal(job.projectSummary.projectsWithFloorPlans, 1);
    assert.equal(job.projectSummary.projectsWithNoFloorPlans, 1);

    // Project B (has_polygon: false) and non-floor-plan images were never fetched
    assert.equal(calls.some((u) => u.includes(PROJECT_B)), false);
    assert.equal(calls.some((u) => u.includes('t=amenity') || u.includes('t=render')), false);

    // CSV includes has_polygon column and no_floor_plans sentinel row for Project C
    const csvText = await readFile(job.csvPath, 'utf8');
    assert.match(csvText, /has_polygon/);
    assert.match(csvText, new RegExp(`${PROJECT_A}.*${FP_IMG}.*FLOOR_PLAN_GOOD_SINGLE,true,400,ok`));
    assert.match(csvText, new RegExp(`${PROJECT_C}.*,true,,no_floor_plans,`));

    // Resuming skips both Project A and Project C with 0 detail API calls
    const callsBeforeResume = calls.length;
    const resumeRes = await fetch(`${base}/v1/projects/analyze-polygon-floor-plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resumeCsv: job.csvFileName }),
    }).then((r) => r.json());

    let resumedJob;
    for (let i = 0; i < 40; i++) {
      resumedJob = await fetch(`${base}/v1/projects/analyze-all/${resumeRes.id}`).then((r) => r.json());
      if (resumedJob.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(resumedJob.status, 'completed');
    assert.equal(resumedJob.projectsSkippedCached, 2);
    assert.equal(resumedJob.projectSummary.projectsWithGoodFloorPlans, 1);
    assert.equal(resumedJob.projectSummary.projectsWithNoFloorPlans, 1);
    assert.equal(calls.slice(callsBeforeResume).some((u) => u.includes(`/api/public/projects/${PROJECT_A}`) || u.includes(`/api/public/projects/${PROJECT_C}`)), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(reportsDir, { recursive: true, force: true });
  }
});
