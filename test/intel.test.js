import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as mupdf from 'mupdf';
import { cropProofFromDocument, openPdfForDeepInspection, parseNormalizedBbox, planPdfPageBatches, renderGeoHazardProofCard, extractPdfPagesForInspection } from '../src/proof-cropper.js';
import { analyzeProjectGeoHazards, extractProjectGeoContext, makeFactId } from '../src/geo-hazards.js';
import { createProjectIntelAnalyzer, normalizeFactKey, normalizeFactRow, formatIntelCsv, loadCompletedIntelFromCsv, buildProjectIntelSummaries, INTEL_CSV_HEADERS, createGeminiJsonCaller, extractDeterministicSiteInsights, extractDeterministicUnitTypeInsights } from '../src/project-intel-analyzer.js';
import { createServer } from '../src/server.js';

const PID = '984dada2-3556-5b84-a381-348bc87760a3';
function textPdf() {
  const stream = 'BT /F1 18 Tf 30 140 Td (Permanent power approval pending) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  for (const [i, obj] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}
function png() {
  const doc = mupdf.Document.openDocument(textPdf(), 'application/pdf'); const page = doc.loadPage(0);
  const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  try { return Buffer.from(pix.asPNG()); } finally { pix.destroy(); page.destroy(); doc.destroy(); }
}
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
async function temporary(t) { const dir = await mkdtemp(path.join(os.tmpdir(), 'intel-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }

test('proof cropper finds PDF text, crops image pixels and renders vector geo PNGs', () => {
  assert.deepEqual(parseNormalizedBbox([0, 0, 1, 1]), [0, 0, 1000, 1000]);
  assert.deepEqual(parseNormalizedBbox('0,0,1000,1000'), [0, 0, 1000, 1000]);
  const crop = cropProofFromDocument({ bytes: textPdf(), proofExcerpt: 'Permanent power approval pending' });
  assert.ok(['text_search', 'hybrid'].includes(crop.method));
  assert.deepEqual(crop.bytes.subarray(0, 8), pngMagic);
  const imageCrop = cropProofFromDocument({ bytes: png(), mimeType: 'image/png', bboxNorm: [120, 40, 550, 950] });
  assert.equal(imageCrop.method, 'vision_bbox'); assert.ok(imageCrop.width >= 500 && imageCrop.width <= 1482); assert.ok(imageCrop.height > 50);
  assert.deepEqual(imageCrop.bytes.subarray(0, 8), pngMagic);
  const card = renderGeoHazardProofCard({ lat: 13, lng: 77, projectName: 'Test parcel' });
  assert.deepEqual(card.bytes.subarray(0, 8), pngMagic);
  const inspection = extractPdfPagesForInspection(textPdf());
  assert.match(inspection.pages[0].text, /Permanent power/); assert.equal(inspection.selectedPages.length, 1);
});

test('geo hazards classify nearby 66 kV line, lake, empty map and reuse disk cache', async t => {
  const dir = await temporary(t); let calls = 0;
  const elements = [
    { type: 'way', id: 1, tags: { power: 'line', voltage: '66000' }, geometry: [{ lat: 13 + 30 / 111320, lon: 77 - 0.001 }, { lat: 13 + 30 / 111320, lon: 77 + 0.001 }] },
    { type: 'node', id: 2, tags: { natural: 'water', water: 'lake' }, lat: 13 + 80 / 111320, lon: 77 },
  ];
  const options = { project: { id: PID, name: 'Parcel' }, projectDetail: { latitude: 13, longitude: 77 }, outputDir: dir, cacheDir: path.join(dir, 'cache'), fetchImpl: async () => { calls++; return Response.json({ elements }); } };
  const rows = await analyzeProjectGeoHazards(options);
  assert.equal(rows.find(r => r.fact_key === 'geo.electric_line_hazard').verdict, 'RISK');
  assert.equal(rows.find(r => r.fact_key === 'geo.waterbody_drain_buffer').verdict, 'WATCH');
  for (const row of rows.filter(r => r.proof_image_ref)) { assert.equal(normalizeFactRow(row).proof_worth_showing, true); assert.deepEqual((await readFile(path.join(dir, 'proof-crops', PID, path.basename(row.proof_image_ref)))).subarray(0, 8), pngMagic); }
  await analyzeProjectGeoHazards(options); assert.equal(calls, 1);
  const empty = await analyzeProjectGeoHazards({ ...options, cacheDir: null, fetchImpl: async () => Response.json({ elements: [] }) });
  assert.equal(empty.find(r => r.fact_key === 'geo.electric_line_hazard').verdict, 'GOOD');
  assert.equal(empty.find(r => r.fact_key === 'geo.waterbody_drain_buffer').verdict, 'GOOD');
  assert.equal(extractProjectGeoContext({ latitude: 13, longitude: 77, site_boundary_geojson: { type: 'Polygon', coordinates: [[[77,13],[77.01,13],[77,13.01],[77,13]]] } }).sitePolygonCoords.length, 4);
});

test('fact normalization, 26-column CSV round trip and project summary counts', async t => {
  const dir = await temporary(t);
  const row = normalizeFactRow({ project_id: PID, fact_key: 'Geo.Test', verdict: 'risk', severity: 99, confidence: 2, agent_id: 'KARTHIK', hud_headline: 'A, "quoted" headline', spoken_answer: 'Power\nline', crop_bbox_norm: '0,0,1000,1000', proof_worth_showing: 'true', structured_json: { distance: 30 } });
  assert.equal(INTEL_CSV_HEADERS.length, 26); assert.equal(row.severity, 3); assert.equal(row.confidence, 1); assert.equal(row.agent_id, 'karthik'); assert.equal(row.proof_worth_showing, true);
  assert.equal(normalizeFactRow({ verdict: 'invalid' }).verdict, 'INFO');
  const file = path.join(dir, 'agent-intelligence-test.csv'); await writeFile(file, formatIntelCsv([row]));
  const loaded = await loadCompletedIntelFromCsv(file); assert.deepEqual(loaded.existingRows, [row]); assert.ok(loaded.completedProjectIds.has(PID));
  assert.equal(buildProjectIntelSummaries(loaded.existingRows)[0].risk_count, 1);
});

test('Gemini JSON caller falls back after 404 and retains the working model', async () => {
  const models = [];
  const caller = createGeminiJsonCaller({ model: 'missing', fallbackModel: 'working', client: { models: { async generateContent(req) { models.push(req.model); if (req.model === 'missing') throw Object.assign(new Error('Missing model'), { status: 404 }); assert.equal(req.config.responseMimeType, 'application/json'); return { text: '{"findings":[]}', usageMetadata: { promptTokenCount: 12 } }; } } } });
  assert.equal((await caller({ parts: ['test'] })).inputTokens, 12); await caller({ parts: ['test'] }); assert.deepEqual(models, ['missing', 'working', 'working']);
});

test('failed geo scans produce visible MISSING facts and null site metrics never become zero-valued claims', async t => {
  const dir = await temporary(t);
  assert.deepEqual(extractDeterministicSiteInsights({ projectId: PID, projectName: 'No metrics', detail: { project: { total_units: null, flats_per_acre: null, open_space_pct: null, total_parking_covered: null, loading_factor_pct: null } } }), []);
  const analyzer = createProjectIntelAnalyzer({ reportsDir: dir, verbose: false, fetchImpl: async () => Response.json({ project: { marketing_name: 'Test' } }), geoAnalyzer: async () => { throw new Error('Overpass unavailable'); } });
  const job = analyzer.start({ projectIds: [PID], domains: ['geo'] }); await analyzer.waitFor(job.id);
  const done = analyzer.get(job.id); assert.equal(done.status, 'completed'); assert.equal(done.warnings.length, 1);
  assert.equal(done.results[0].verdict, 'MISSING'); assert.equal(done.results[0].agent_id, 'karthik'); assert.match(done.results[0].spoken_answer, /Overpass unavailable/);
  assert.match(await readFile(path.join(dir, done.csvPath), 'utf8'), /MISSING/);
});

test('cancellation during the final project remains cancelled and custom resume names preserve the master CSV', async t => {
  const dir = await temporary(t); let release, entered;
  const gate = new Promise(r => { release = r; }); const started = new Promise(r => { entered = r; });
  const analyzer = createProjectIntelAnalyzer({ reportsDir: dir, verbose: false, fetchImpl: async () => Response.json({ project: {} }), geoAnalyzer: async () => { entered(); await gate; return []; } });
  const job = analyzer.start({ projectIds: [PID], domains: ['geo'] }); await started; analyzer.cancel(job.id); release(); await analyzer.waitFor(job.id); assert.equal(analyzer.get(job.id).status, 'cancelled');
  const row = normalizeFactRow({ project_id: PID, hud_headline: 'Existing fact', spoken_answer: 'Existing answer' });
  await writeFile(path.join(dir, 'custom.csv'), formatIntelCsv([row]));
  const resumed = analyzer.start({ projectIds: [PID], resumeCsv: 'custom.csv' }); await analyzer.waitFor(resumed.id);
  const done = analyzer.get(resumed.id); assert.notEqual(done.csvPath, done.summaryCsvPath); assert.equal((await loadCompletedIntelFromCsv(path.join(dir, 'custom.csv'))).existingRows[0].fact_id, row.fact_id);
});

test('full intelligence job writes proofs and summaries, resumes without API calls, and handles listing limits', async t => {
  const dir = await temporary(t); let fetches = 0, aiCalls = 0;
  const detail = { project: { marketing_name: 'Test Parcel', tier: 'gold', total_units: 200, flats_per_acre: 70, open_space_pct: 80, project_documents: [{ document_id: 'noc', document_label: 'RERA: BESCOM_NOC.pdf', signed_url: '/api/public/images?id=noc', content_type: 'application/pdf', file_size_bytes: 1000 }] }, unit_types: [{ unit_type_id: 'unit', floor_plan_media: { floor_plan_image_id: 'plan', floor_plan_image_signed_url: '/api/public/images?id=plan' } }] };
  const fetchImpl = async (url, opts) => { fetches++; const u = new URL(url); if (u.pathname.endsWith('/listing')) return Response.json({ items: [{ project_id: 'skip' }, { project_id: PID }], meta: { has_more: false } }); if (u.pathname.includes('/projects/')) return Response.json(detail); assert.equal(opts.headers.origin, 'https://beta.app.gruha.ai'); assert.ok(opts.headers.referer); return new Response(u.searchParams.get('id') === 'noc' ? textPdf() : png(), { headers: { 'content-type': u.searchParams.get('id') === 'noc' ? 'application/pdf' : 'image/png' } }); };
  const analyzer = createProjectIntelAnalyzer({ reportsDir: dir, fetchImpl, verbose: false, requestDelayMs: 0, geoAnalyzer: async () => [normalizeFactRow({ project_id: PID, fact_key: 'geo.test', domain: 'geo_hazard', agent_id: 'karthik', hud_headline: 'Mapped context', spoken_answer: 'Mapped surroundings.' })], geminiCaller: async () => { aiCalls++; return { inputTokens: 10, data: { findings: [{ fact_key: 'proof.test', hud_headline: 'Check approval', spoken_answer: 'Approval needs verification.', verdict: 'WATCH', proof_worth_showing: true, bbox_norm: [100, 30, 600, 950], proof_excerpt: 'Permanent power approval pending' }] } }; } });
  const started = analyzer.start({ projectIds: [PID] }); await analyzer.waitFor(started.id); const job = analyzer.get(started.id);
  assert.equal(job.status, 'completed', job.error); assert.equal(aiCalls, 2); assert.equal(job.totalInputTokens, 20); assert.ok(job.results.some(r => r.proofUrl));
  assert.ok((await readFile(path.join(dir, job.csvPath), 'utf8')).startsWith(INTEL_CSV_HEADERS.join(','))); assert.match(await readFile(path.join(dir, job.summaryCsvPath), 'utf8'), /Test Parcel/);
  const before = fetches; const resumed = analyzer.start({ projectIds: [PID], resumeCsv: job.csvPath }); await analyzer.waitFor(resumed.id); assert.equal(fetches, before); assert.equal(analyzer.get(resumed.id).projectsResumed, 1);
  const listed = analyzer.start({ domains: ['site'], offset: 1, maxProjects: 1, tiers: ['gold'] }); await analyzer.waitFor(listed.id); assert.equal(analyzer.get(listed.id).status, 'completed'); assert.equal(analyzer.get(listed.id).totalProjects, 1);
});

test('asset downloads retry transport errors and refresh expired signed unit-plan URLs', async t => {
  const dir = await temporary(t); let details = 0, expired = 0, transient = 0;
  const analyzer = createProjectIntelAnalyzer({ reportsDir: dir, verbose: false, requestDelayMs: 0,
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/projects/')) { details++; return Response.json({ project: {}, unit_types: [{ floor_plan_media: { floor_plan_image_id: 'plan', floor_plan_image_signed_url: '/api/public/images?version=' + (details === 1 ? 'expired' : 'fresh') } }] }); }
      if (u.searchParams.get('version') === 'expired') { expired++; return new Response('', { status: 403 }); }
      if (transient++ === 0) throw new TypeError('fetch failed');
      if (transient === 2) return new Response(new ReadableStream({ start(controller) { controller.error(new Error('terminated')); } }));
      return new Response(png(), { headers: { 'content-type': 'image/png' } });
    }, geminiCaller: async () => ({ inputTokens: 1, outputTokens: 2, data: { findings: [{ hud_headline: 'Refreshed plan', spoken_answer: 'Read from refreshed plan.' }] } }),
  });
  const job = analyzer.start({ projectIds: [PID], domains: ['floor_plan'] }); await analyzer.waitFor(job.id);
  const done = analyzer.get(job.id); assert.equal(done.status, 'completed'); assert.equal(done.warnings.length, 0); assert.equal(done.results.length, 1); assert.equal(details, 2); assert.equal(expired, 1); assert.equal(transient, 3); assert.equal(done.totalOutputTokens, 2);
});

test('intel API validates input, starts injected jobs, exports and paginates, cancels and safely serves proofs without a key', async t => {
  const dir = await temporary(t); await mkdir(path.join(dir, 'proof-crops', PID), { recursive: true }); await writeFile(path.join(dir, 'proof-crops', PID, 'sample.png'), png());
  let options; const job = { id: 'abc', status: 'running', results: [{ fact_id: 'one' }, { fact_id: 'two' }] };
  const fake = { reportsDir: dir, start(o) { options = o; return job; }, get: (id, since) => id === 'abc' ? { ...job, results: job.results.slice(since ?? 0) } : null, cancel: () => ({ ...job, status: 'cancelled' }), getCsv: (_, { summary }) => ({ fileName: summary ? 'summary.csv' : 'facts.csv', csv: summary ? 'project_id\n' : 'fact_id\n' }), getProofFilePath: () => null };
  const server = createServer({ apiKey: '', intelAnalyzer: fake, reportsDir: dir }); await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = body => fetch(base + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ projectIds: [PID], domains: ['geo'], maxPlansPerProject: 0 })).status, 202); assert.deepEqual(options.projectIds, [PID]);
  for (const body of [{ resumeCsv: '../x.csv' }, { projectIds: ['wrong'] }, { domains: [] }, { maxProjects: 0 }, { offset: -1 }, { maxDocsPerProject: 26 }]) assert.equal((await post(body)).status, 400);
  for (const format of ['csv', 'summary_csv', 'json']) { const res = await fetch(base + '/v1/intel/analyze/abc?format=' + format); assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), format === 'json' ? /application\/json/ : /text\/csv/); assert.match(res.headers.get('content-disposition'), /attachment/); }
  assert.equal((await fetch(base + '/v1/intel/analyze/abc?page=2&pageSize=1').then(r => r.json())).results[0].fact_id, 'two');
  assert.equal((await fetch(base + '/v1/intel/analyze/abc?since=1').then(r => r.json())).results.length, 1);
  assert.equal((await fetch(base + '/v1/intel/analyze/abc?since=0&page=1')).status, 400);
  assert.equal((await fetch(base + '/v1/intel/analyze/abc', { method: 'DELETE' }).then(r => r.json())).status, 'cancelled');
  assert.ok([400,404].includes((await fetch(base + '/v1/intel/proofs/' + PID + '/..%2F.env')).status));
  const standalone = createServer({ apiKey: '', reportsDir: dir }); await new Promise(r => standalone.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => standalone.close(r)));
  const other = `http://127.0.0.1:${standalone.address().port}`;
  const proof = await fetch(other + '/v1/intel/proofs/' + PID + '/sample.png'); assert.equal(proof.status, 200); assert.equal(proof.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await proof.arrayBuffer()).subarray(0,8), pngMagic);
  assert.equal((await fetch(other + '/v1/intel/analyze', { method: 'POST' })).status, 503);
});

function multiPageTextPdf(pageTexts) {
  const n = pageTexts.length;
  const pageObjIds = pageTexts.map((_, i) => 3 + i * 2);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageObjIds.map(id => `${id} 0 R`).join(' ')}] /Count ${n} >>`,
  ];
  const fontObjId = 3 + n * 2;
  for (let i = 0; i < n; i++) {
    const contentId = pageObjIds[i] + 1;
    const stream = `BT /F1 12 Tf 30 140 Td (${pageTexts[i]}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1800 200] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  for (const [i, obj] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(off => String(off).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}

test('deep PDF reader inspects all pages in batches and reuses handle for proof crops', () => {
  const longText = 'P'.repeat(160);
  const pdf = multiPageTextPdf([
    `Clause 1 possession grace period ${longText}`,
    `Clause 2 delay interest rate ${longText}`,
    `Clause 3 cancellation charges ${longText}`,
    `Clause 4 corpus maintenance ${longText}`,
    `Clause 5 defect liability ${longText}`,
    `Clause 6 escrow account ${longText}`,
  ]);
  const reader = openPdfForDeepInspection(pdf);
  try {
    assert.equal(reader.pageCount, 6);
    assert.equal(reader.inspectedPageCount, 6);
    assert.equal(reader.pages.length, 6);
    const textBatches = planPdfPageBatches(reader.pages, { isDrawing: false, textBatchSize: 4 });
    assert.equal(textBatches.length, 2);
    assert.deepEqual(textBatches.map(b => b.pages.length), [4, 2]);
    const drawBatches = planPdfPageBatches(reader.pages, { isDrawing: true, drawingBatchSize: 1 });
    assert.equal(drawBatches.length, 6);
    const img = reader.renderPageImage(6, { scale: 1.0, maxDimension: 800 });
    assert.deepEqual(img.bytes.subarray(0, 8), pngMagic);
    const crop = reader.cropProof({ pageNumber: 5, proofExcerpt: 'Clause 5 defect liability' });
    assert.ok(crop && ['text_search', 'hybrid'].includes(crop.method));
  } finally {
    reader.close();
  }
});

test('deep mode reads every doc & page, handles broken files, normalizes fact_key before hashing, avoids collisions, and runs synthesis', async t => {
  const dir = await temporary(t);
  const multiPdf = multiPageTextPdf([
    'BESCOM power sanction 2500 kVA permanent line required',
    'STP capacity 200 KLD dual plumbing mandated',
    'Fire setback 8 meters required around towers',
    'AAI elevation clearance 112m AMSL granted',
    'Balance sheet net profit 42 crore FY23',
  ]);
  const detail = {
    project: {
      marketing_name: 'Deep Test Tower', tier: 'gold', total_units: 200, total_towers: 2,
      flats_per_acre: 70, open_space_pct: 78, fsi_allowed: 2.5, fsi_consumed: 2.4, ground_coverage_pct: 22,
      total_built_up_area_sqm: 30000, clubhouse: true, clubhouse_area_sqm: 2000, is_gated_community: true,
      construction_type: 'Mivan Shear Wall', city_climate_zone: 'Tropical Savanna', avg_annual_direct_sun_hours: 2500,
      estimated_gdc_crore: 350, bhk_types_offered: ['2 BHK', '3 BHK'], launch_date: '2024-01-01',
      rera_registration_date: '2024-02-01', rera_expiry_date: '2028-12-31',
      project_images: [
        { project_image_id: 'mp1', image_type: 'master_plan', content_type: 'image/png', signed_url: '/api/public/images?id=mp1' },
        { project_image_id: 'am1', image_type: 'amenity', content_type: 'image/png', signed_url: '/api/public/images?id=am1' },
      ],
      project_documents: [
        { document_id: 'doc-multi', document_label: 'RERA: ATS_Agreement.pdf', signed_url: '/api/public/images?id=doc-multi', content_type: 'application/pdf', file_size_bytes: 5000 },
        { document_id: 'doc-spec', document_label: 'RERA: Project_Specifications.pdf', signed_url: '/api/public/images?id=doc-spec', content_type: 'application/pdf', file_size_bytes: 3000 },
        { document_id: 'doc-fin', document_label: 'RERA: Balance_Sheet.pdf', signed_url: '/api/public/images?id=doc-fin', content_type: 'application/pdf', file_size_bytes: 3000 },
        { document_id: 'doc-broken', document_label: 'RERA: BMRCL__Annexure_-_103', signed_url: '/api/public/images?id=doc-broken', content_type: 'application/octet-stream', file_size_bytes: 0 },
      ],
    },
    unit_types: [
      { unit_type_id: 'u1', unit_type_name: '3 BHK Luxe', bedroom_count: 3, bathroom_count: 3, carpet_area_sqm: 100, super_built_up_area_sqm: 150, unit_primary_facing: 'East', floor_plan_media: { floor_plan_image_id: 'fp1', floor_plan_image_signed_url: '/api/public/images?id=fp1', floor_plan_image_content_type: 'image/png' } },
      { unit_type_id: 'u2', unit_type_name: '2 BHK Smart', bedroom_count: 2, bathroom_count: 2, carpet_area_sqm: 70, super_built_up_area_sqm: 100, unit_primary_facing: 'North' },
    ],
    meta: { unit_instances_total: 180 },
  };
  const seenPrompts = [];
  const analyzer = createProjectIntelAnalyzer({
    reportsDir: dir, verbose: false, requestDelayMs: 0,
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/projects/')) return Response.json(detail);
      const id = u.searchParams.get('id');
      if (id === 'doc-multi' || id === 'doc-spec' || id === 'doc-fin') return new Response(multiPdf, { headers: { 'content-type': 'application/pdf' } });
      return new Response(png(), { headers: { 'content-type': 'image/png' } });
    },
    geoAnalyzer: async () => [],
    geminiCaller: async ({ systemInstruction, parts }) => {
      const header = String(parts[0] || '');
      seenPrompts.push(header);
      if (systemInstruction.includes('Chief Buyer-Advisory')) {
        return { inputTokens: 5, outputTokens: 5, data: { findings: [{ fact_key: 'synthesis.height_check', hud_headline: 'Cross-doc check ok', spoken_answer: 'Synthesized height across docs.', verdict: 'INFO' }] } };
      }
      if (header.includes('Inspecting Pages:')) {
        const pageMatch = header.match(/Inspecting Pages:\s*([0-9,\s]+)/);
        const pages = pageMatch ? pageMatch[1].split(',').map(s => Number(s.trim())).filter(Boolean) : [1];
        return {
          inputTokens: 10, outputTokens: 8,
          data: { findings: pages.map(pg => ({ fact_key: 'ATS Clause Check', agent_id: 'simran', domain: 'finance_ats', hud_headline: `Clause found on page ${pg}`, spoken_answer: `Detailed clause text on page ${pg}.`, verdict: 'WATCH', source_page: pg, proof_worth_showing: true, bbox_norm: [100, 30, 600, 950], proof_excerpt: pg === 1 ? 'BESCOM power sanction' : 'Fire setback' })) },
        };
      }
      return { inputTokens: 6, outputTokens: 4, data: { findings: [{ fact_key: 'Room Size Check', hud_headline: 'Spacious room', spoken_answer: 'Clear room sizing.', verdict: 'GOOD', domain: 'room_usability', proof_worth_showing: false }] } };
    },
  });

  const job = analyzer.start({ mode: 'deep', projectIds: [PID] });
  await analyzer.waitFor(job.id);
  const done = analyzer.get(job.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.mode, 'deep');
  assert.equal(done.pagesTotal, 15);
  assert.equal(done.pagesCompleted, 15);
  // All 3 multi-page PDFs (including Specs & Balance Sheet) + unit plans + master/amenity images + broken row + synthesis!
  const keys = new Set(done.results.map(r => r.fact_key));
  assert.ok(keys.has('site.fsi_and_ground_coverage'));
  assert.ok(keys.has('amenities.clubhouse_and_gated'));
  assert.ok(keys.has('geo.climate_and_sunlight'));
  assert.ok(keys.has('finance.project_scale_gdc'));
  assert.ok(keys.has('project.construction_and_specs'));
  assert.ok(keys.has('legal.timeline_milestones'));
  assert.ok(keys.has('inventory.unit_mix_summary'));
  assert.ok(keys.has('unit.metrics_summary'));
  assert.ok(keys.has('rera.document_inventory'));
  assert.ok(keys.has('rera.annexure_empty_or_broken'));
  assert.ok(keys.has('synthesis.cross_doc_check') === false && keys.has('synthesis.height_check'));
  // Ensure normalized fact_key matched hash in makeFactId for page-scoped deep rows (all 5 pages of doc-multi survived!)
  const atsRows = done.results.filter(r => r.source_doc_id === 'doc-multi');
  assert.equal(atsRows.length, 5);
  assert.equal(new Set(atsRows.map(r => r.fact_id)).size, 5);
  assert.equal(atsRows[0].fact_key, normalizeFactKey('ATS Clause Check'));
  assert.equal(atsRows[0].fact_id, makeFactId(PID, 'doc-multi::p1', normalizeFactKey('ATS Clause Check')));
  assert.ok(done.stats.byAgent.riya >= 4);
  assert.ok(done.stats.byDomain.promoter_financials >= 1);
  assert.ok(extractDeterministicUnitTypeInsights({ projectId: PID, projectName: 'Empty', detail: {} }).length === 0);

  // Also check server validates mode='deep' higher caps while standard mode rejects maxDocsPerProject=26
  const fake = { reportsDir: dir, start: (o) => ({ id: 'j1', status: 'running', ...o, results: [] }), get: () => null, cancel: () => null, getCsv: () => null, getProofFilePath: () => null };
  const server = createServer({ apiKey: '', intelAnalyzer: fake, reportsDir: dir }); await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'deep', maxDocsPerProject: 200, maxPlansPerProject: 50, maxPagesPerDoc: 100 }) })).status, 202);
  assert.equal((await fetch(base + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'invalid' }) })).status, 400);
});
