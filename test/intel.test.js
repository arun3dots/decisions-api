import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as mupdf from 'mupdf';
import { cropProofFromDocument, normalizeProofAnnotations, openPdfForDeepInspection, parseNormalizedBbox, planPdfPageBatches, renderGeoHazardProofCard, extractPdfPagesForInspection } from '../src/proof-cropper.js';
import { analyzeProjectGeoHazards, extractProjectGeoContext, makeFactId } from '../src/geo-hazards.js';
import { createDeepSeekJsonCaller, createOpenAiJsonCaller, createProjectIntelAnalyzer, DEFAULT_INTEL_MODEL, FALLBACK_INTEL_MODEL, getAvailableIntelProviders, isFatalBillingOrAuthError, normalizeFactKey, normalizeFactRow, formatIntelCsv, loadClassifiedReraIndex, loadCompletedIntelFromCsv, buildProjectIntelSummaries, INTEL_CSV_HEADERS, createGeminiJsonCaller, extractDeterministicSiteInsights, extractDeterministicUnitTypeInsights, resolveIntelReasoningConfig } from '../src/project-intel-analyzer.js';
import { detectMimeFromBytes, fetchS3Object, loadDbExportDocumentsByProject } from '../src/s3-client.js';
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

test('fact normalization, 34-column CSV round trip and project summary counts', async t => {
  const dir = await temporary(t);
  const row = normalizeFactRow({ project_id: PID, fact_key: 'Geo.Test', verdict: 'risk', severity: 99, confidence: 2, agent_id: 'KARTHIK', hud_headline: 'A, "quoted" headline', spoken_answer: 'Power\nline', crop_bbox_norm: '0,0,1000,1000', proof_worth_showing: 'true', structured_json: { distance: 30 } });
  assert.equal(INTEL_CSV_HEADERS.length, 34); assert.equal(row.severity, 3); assert.equal(row.confidence, 1); assert.equal(row.agent_id, 'karthik'); assert.equal(row.proof_worth_showing, true); assert.equal(row.token_role, 'none'); assert.equal(row.row_total_tokens, 0);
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
  const analyzer = createProjectIntelAnalyzer({
    reportsDir: dir, fetchImpl, verbose: false, requestDelayMs: 0,
    decisionClient: {},
    reraClassifier: async () => ({ categoryGroup: 'NOC & Clearances', documentType: 'Electricity NOC (BESCOM)', confidence: 0.96, usage: { total_input_tokens: 45, total_output_tokens: 5 } }),
    imageClassifier: async () => ({ answers: { is_floor_plan: { noul: 0.98 } }, usage: { total_input_tokens: 20, total_output_tokens: 2 } }),
    geoAnalyzer: async () => [normalizeFactRow({ project_id: PID, fact_key: 'geo.test', domain: 'geo_hazard', agent_id: 'karthik', hud_headline: 'Mapped context', spoken_answer: 'Mapped surroundings.' })],
    geminiCaller: async () => { aiCalls++; return { inputTokens: 10, data: { findings: [{ fact_key: 'proof.test', hud_headline: 'Check approval', spoken_answer: 'Approval needs verification.', verdict: 'WATCH', proof_worth_showing: true, bbox_norm: [100, 30, 600, 950], proof_excerpt: 'Permanent power approval pending' }] } }; },
  });
  const started = analyzer.start({ projectIds: [PID] }); await analyzer.waitFor(started.id); const job = analyzer.get(started.id);
  assert.equal(job.status, 'completed', job.error); assert.equal(aiCalls, 2); assert.equal(job.totalInputTokens, 85); assert.equal(job.tokenUsage.decisions.calls, 2); assert.equal(job.tokenUsage.decisions.totalTokens, 72); assert.ok(job.results.some(r => r.proofUrl));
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
    decisionClient: {},
    reraClassifier: async (_c, { documentLabel }) => {
      if (documentLabel.includes('ATS_Agreement')) return { categoryGroup: 'Buyer Agreements', documentType: 'Agreement for Sale (ATS)', confidence: 0.95, usage: { total_input_tokens: 30 } };
      if (documentLabel.includes('Project_Specifications')) return { categoryGroup: 'Technical & Project Specs', documentType: 'Technical / Project Specifications', confidence: 0.94, usage: { total_input_tokens: 30 } };
      return { categoryGroup: 'Taxes & Financials', documentType: 'Balance Sheet', confidence: 0.93, usage: { total_input_tokens: 30 } };
    },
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

test('db_s3 runner mode reads DB export CSV, downloads via S3 SigV4, fails fast on 402, resumes incomplete docs, and exposes safe /v1/intel/config', async t => {
  const dir = await temporary(t);
  const dbCsv = path.join(dir, 'rera-db-export.csv');
  const listingPath = path.join(dir, 'listing.json');
  const pid2 = '11111111-2222-4333-8444-555555555555';
  await writeFile(listingPath, JSON.stringify({
    projects: [
      { projectId: PID, projectName: 'Gold Tower', tier: 'gold', hasPolygon: true },
      { projectId: pid2, projectName: 'Copper Tower', tier: 'copper', hasPolygon: true },
    ],
  }));
  await writeFile(dbCsv, [
    'project_id,project_name,has_polygon,document_id,document_label,s3_storage_id,content_type,file_size_bytes,source,image_type',
    `${pid2},Copper Tower,t,doc-c,RERA: NOC_FIRE.pdf,gruhadocs/c.pdf,application/pdf,1000,project_documents,`,
    `${PID},Gold Tower,t,doc-ok,RERA: NOC_BESCOM.pdf,gruhadocs/bescom.pdf,application/pdf,1200,project_documents,`,
    `${PID},Gold Tower,t,doc-retry,RERA: NOC_BWSSB.pdf,gruhadocs/bwssb.pdf,application/pdf,1200,project_documents,`,
    `${PID},Gold Tower,t,doc-ok,RERA: NOC_BESCOM.pdf,gruhadocs/bescom.pdf,application/pdf,1200,project_documents,`,
  ].join('\n'));

  const loaded = await loadDbExportDocumentsByProject(dbCsv, { listingPath, tiers: ['gold', 'copper'] });
  assert.deepEqual(loaded.projects.map(p => p.projectId), [PID, pid2]);
  assert.equal(loaded.byProject.get(PID).files.length, 2);
  assert.equal(detectMimeFromBytes(textPdf(), 'application/octet-stream', 'x.bin'), 'application/pdf');
  assert.equal(isFatalBillingOrAuthError(new Error('{"error":{"code":402,"message":"Your prepayment credits are depleted."}}')), true);
  assert.equal(isFatalBillingOrAuthError(new Error('timeout')), false);

  const s3Cfg = { bucket: 'test-bucket', region: 'ap-south-1', accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'SECRETEXAMPLE', endpointUrl: '' };
  let seenAuth = '';
  const s3Res = await fetchS3Object('gruhadocs/bescom.pdf', s3Cfg, {
    fetchImpl: async (url, opts) => { seenAuth = opts.headers.Authorization; assert.match(String(url), /test-bucket\.s3\.ap-south-1\.amazonaws\.com\/gruhadocs\/bescom\.pdf/); return new Response(textPdf(), { headers: { 'content-type': 'application/octet-stream' } }); },
  });
  assert.equal(s3Res.mimeType, 'application/pdf');
  assert.match(seenAuth, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\//);

  // 1) db_s3 works with failing project detail API on noc_legal-only run, zero /rera-files call, and fails fast on HTTP 402.
  const s3Hits = [];
  let aiCalls = 0;
  const analyzerFail = createProjectIntelAnalyzer({
    reportsDir: dir, verbose: false, requestDelayMs: 0, s3Config: s3Cfg,
    decisionClient: {},
    reraClassifier: async (_c, { documentLabel }) => ({
      categoryGroup: 'NOC & Clearances',
      documentType: documentLabel.includes('BWSSB') ? 'Water & Sewage NOC (BWSSB)' : 'Electricity NOC (BESCOM)',
      confidence: 0.95,
      usage: { total_input_tokens: 25 },
    }),
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/projects/')) return new Response('', { status: 500 });
      s3Hits.push(u);
      return new Response(textPdf(), { headers: { 'content-type': 'application/pdf' } });
    },
    geminiCaller: async () => {
      aiCalls++;
      if (aiCalls === 2) {
        throw new Error('{"error":{"code":402,"message":"Your prepayment credits are depleted."}}');
      }
      return { inputTokens: 10, outputTokens: 5, data: { findings: [{ fact_key: 'noc.bescom_ok', hud_headline: 'BESCOM ok', spoken_answer: 'Permanent sanction.', verdict: 'GOOD', source_page: 1 }] } };
    },
  });
  const failJob = analyzerFail.start({ mode: 'deep', source: 'db_s3', dbExportPath: dbCsv, listingPath, projectIds: [PID], domains: ['noc_legal'] });
  await analyzerFail.waitFor(failJob.id);
  const failed = analyzerFail.get(failJob.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /402|prepayment/i);
  assert.equal(s3Hits.length, 2);
  assert.ok(failed.results.some(r => r.source_doc_id === 'doc-ok' && r.fact_key === 'noc.bescom_ok'));
  assert.equal(failed.results.filter(r => r.spoken_answer.includes('402')).length, 0);

  // 2) resumeIncomplete skips already-completed doc-ok and runs only doc-retry!
  const retriedDocs = [];
  const analyzerResume = createProjectIntelAnalyzer({
    reportsDir: dir, verbose: false, requestDelayMs: 0, s3Config: s3Cfg,
    decisionClient: {},
    reraClassifier: async (_c, { documentLabel }) => ({
      categoryGroup: 'NOC & Clearances',
      documentType: documentLabel.includes('BWSSB') ? 'Water & Sewage NOC (BWSSB)' : 'Electricity NOC (BESCOM)',
      confidence: 0.95,
      usage: { total_input_tokens: 25 },
    }),
    fetchImpl: async (url) => {
      retriedDocs.push(String(url));
      if (String(url).includes('/projects/')) return new Response('', { status: 500 });
      return new Response(textPdf(), { headers: { 'content-type': 'application/pdf' } });
    },
    geminiCaller: async () => ({ inputTokens: 7, outputTokens: 3, data: { findings: [{ fact_key: 'noc.bwssb_ok', hud_headline: 'BWSSB ok', spoken_answer: 'Water NOC verified.', verdict: 'GOOD', source_page: 1 }] } }),
  });
  const resumed = analyzerResume.start({ mode: 'deep', source: 'db_s3', dbExportPath: dbCsv, listingPath, projectIds: [PID], domains: ['noc_legal'], resumeCsv: failed.csvPath, resumeIncomplete: true });
  await analyzerResume.waitFor(resumed.id);
  const done = analyzerResume.get(resumed.id);
  assert.equal(done.status, 'completed', done.error);
  assert.ok(retriedDocs.some(u => u.includes('bwssb.pdf')));
  assert.ok(!retriedDocs.some(u => u.includes('bescom.pdf')));
  assert.ok(done.results.some(r => r.fact_key === 'noc.bescom_ok'));
  assert.ok(done.results.some(r => r.fact_key === 'noc.bwssb_ok'));

  // 3) Server /v1/intel/config + /v1/intel/analyze validation for new db_s3 options.
  const fake = { reportsDir: dir, start: (o) => ({ id: 'j2', status: 'running', ...o, results: [] }), get: () => null, cancel: () => null, getCsv: () => null, getProofFilePath: () => null };
  const server = createServer({ apiKey: '', intelApiKey: 'test-intel-key', intelAnalyzer: fake, reportsDir: dir });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cfg = await fetch(base + '/v1/intel/config').then(r => r.json());
  assert.equal(cfg.hasIntelApiKey, true);
  assert.equal(cfg.dbExportAvailable, true);
  assert.equal(JSON.stringify(cfg).includes('test-intel-key'), false);
  assert.equal((await fetch(base + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'db_s3', dbExportCsv: 'rera-db-export.csv', resumeIncomplete: true, intelModel: 'gemini-3.5-flash' }) })).status, 202);
  assert.equal((await fetch(base + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'bad' }) })).status, 400);
  assert.equal((await fetch(base + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dbExportCsv: '../.env' }) })).status, 400);
  assert.equal((await fetch(base + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ intelModel: 'bad model!' }) })).status, 400);

  // Strict key isolation: GEMINI_API_KEY alone must NOT be used for /v1/intel/analyze!
  const prevEnvKey = process.env.GEMINI_INTEL_API_KEY;
  const prevOpenAiKey = process.env.OPENAI_API_KEY;
  const prevDeepSeekKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.GEMINI_INTEL_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const isolated = createServer({ apiKey: 'decisions-only-key', reportsDir: dir });
    await new Promise(r => isolated.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => isolated.close(r)));
    const isoBase = `http://127.0.0.1:${isolated.address().port}`;
    const isoCfg = await fetch(isoBase + '/v1/intel/config').then(r => r.json());
    assert.equal(isoCfg.hasIntelApiKey, false);
    assert.equal(isoCfg.providers.deepseek.configured, false);
    assert.equal(isoCfg.providers.openai.configured, false);
    assert.equal(isoCfg.providers.gemini.configured, false);
    assert.equal((await fetch(isoBase + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 503);
    assert.equal((await fetch(isoBase + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'bogus' }) })).status, 400);
  } finally {
    if (prevEnvKey !== undefined) process.env.GEMINI_INTEL_API_KEY = prevEnvKey;
    if (prevOpenAiKey !== undefined) process.env.OPENAI_API_KEY = prevOpenAiKey;
    if (prevDeepSeekKey !== undefined) process.env.DEEPSEEK_API_KEY = prevDeepSeekKey;
  }
});

test('OpenAI Astra caller formats vision + JSON payloads, retries without unsupported temperature, fails fast on quota, and resolves provider cleanly', async () => {
  assert.equal(resolveIntelReasoningConfig({ GEMINI_API_KEY: 'decisions-only' }), null);
  const cfg = resolveIntelReasoningConfig({ OPENAI_API_KEY: 'sk-test-secret', OPENAI_INTEL_MODEL: 'gpt-6.2-astra', OPENAI_REASONING_EFFORT: 'medium' });
  assert.equal(cfg.provider, 'openai');
  assert.equal(cfg.model, 'gpt-6.2-astra');
  assert.equal(cfg.reasoningEffort, 'medium');

  const calls = [];
  const caller = createOpenAiJsonCaller({
    apiKey: 'sk-test-secret',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6.2-astra',
    reasoningEffort: 'medium',
    fetchImpl: async (url, opts) => {
      assert.equal(String(url), 'https://api.openai.com/v1/chat/completions');
      assert.equal(opts.headers.authorization, 'Bearer sk-test-secret');
      const body = JSON.parse(opts.body);
      calls.push(body);
      if (calls.length === 1) {
        return new Response('{"error":{"message":"Unsupported value: temperature"}}', { status: 400 });
      }
      if (calls.length === 3) {
        return new Response('{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}', { status: 429 });
      }
      assert.equal(body.response_format.type, 'json_object');
      assert.equal(body.messages[1].content[1].type, 'image_url');
      assert.match(body.messages[1].content[1].image_url.url, /^data:image\/png;base64,/);
      return Response.json({
        model: 'gpt-6.2-astra',
        choices: [{ message: { content: '{"findings":[{"fact_key":"noc.ok"}]}' } }],
        usage: { prompt_tokens: 120, completion_tokens: 35 },
      });
    },
  });

  const res = await caller({ systemInstruction: 'Return JSON', parts: ['Inspect', { bytes: png(), mimeType: 'image/png' }] });
  assert.equal(calls.length, 2);
  assert.equal('temperature' in calls[1], false);
  assert.equal(res.inputTokens, 120);
  assert.equal(res.outputTokens, 35);
  assert.equal(res.data.findings[0].fact_key, 'noc.ok');

  await assert.rejects(() => caller({ systemInstruction: 'Return JSON', parts: ['Trigger quota'] }), (err) => {
    assert.equal(isFatalBillingOrAuthError(err), true);
    assert.equal(err.status, 402);
    return true;
  });
});

test('DeepSeek caller omits OpenAI image detail, fails fast on 402 Insufficient Balance, and provider resolver handles multi-provider envs', async () => {
  const multiEnv = {
    GEMINI_API_KEY: 'decisions-only',
    OPENAI_API_KEY: 'sk-openai-test',
    DEEPSEEK_API_KEY: 'sk-deepseek-test',
  };
  const avail = getAvailableIntelProviders(multiEnv);
  assert.equal(avail.deepseek.configured, true);
  assert.equal(avail.deepseek.defaultModel, 'deepseek-flash');
  assert.equal(avail.openai.configured, true);
  assert.equal(avail.gemini.configured, false);

  assert.equal(resolveIntelReasoningConfig(multiEnv).provider, 'deepseek');
  assert.equal(resolveIntelReasoningConfig(multiEnv, { providerOverride: 'openai' }).provider, 'openai');
  assert.equal(resolveIntelReasoningConfig(multiEnv, { modelOverride: 'gpt-6.2-astra' }).provider, 'openai');
  assert.equal(resolveIntelReasoningConfig(multiEnv, { providerOverride: 'gemini' }), null);

  let dsCalls = 0;
  const dsCaller = createDeepSeekJsonCaller({
    apiKey: 'sk-deepseek-test',
    fetchImpl: async (url, opts) => {
      dsCalls++;
      assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
      assert.equal(opts.headers.authorization, 'Bearer sk-deepseek-test');
      const body = JSON.parse(opts.body);
      assert.equal(body.model, 'deepseek-flash');
      if (dsCalls === 2) {
        return new Response('{"error":{"message":"Insufficient Balance","type":"invalid_request_error"}}', { status: 402 });
      }
      assert.equal('detail' in body.messages[1].content[1].image_url, false);
      assert.equal(body.response_format.type, 'json_object');
      return Response.json({
        model: 'deepseek-flash',
        choices: [{ message: { content: '{"findings":[{"fact_key":"ds.ok"}]}' } }],
        usage: { prompt_tokens: 90, completion_tokens: 20 },
      });
    },
  });

  const dsRes = await dsCaller({ systemInstruction: 'Return JSON', parts: ['Inspect plan', { bytes: png(), mimeType: 'image/png' }] });
  assert.equal(dsRes.model, 'deepseek-flash');
  assert.equal(dsRes.data.findings[0].fact_key, 'ds.ok');

  await assert.rejects(() => dsCaller({ systemInstruction: 'Return JSON', parts: ['Trigger 402'] }), (err) => {
    assert.equal(isFatalBillingOrAuthError(err), true);
    assert.equal(err.status, 402);
    return true;
  });
});

test('annotated proof crops include red dotted circle/pathway/box markings, notes and provenance; gemini_decisions defaults to Carbon/Hydrogen', () => {
  assert.equal(DEFAULT_INTEL_MODEL, 'gemini-4-carbon');
  assert.equal(FALLBACK_INTEL_MODEL, 'gemini-4-hydrogen');

  const anns = normalizeProofAnnotations([
    { shape: 'line', points: [[0.5, 0.1], [0.5, 0.9]], label: 'Main pathway', note: '8m fire-tender loop' },
    { shape: 'circle', center: [0.35, 0.45], radius: 0.08, label: 'Approval stamp', note: 'Verify validity date' },
    { shape: 'rect', bbox_norm: [600, 500, 820, 850], label: 'STP yard', note: 'Near tower corner' },
  ]);
  assert.equal(anns.length, 3);
  assert.equal(anns[0].shape, 'line');
  assert.deepEqual(anns[0].points, [[500, 100], [500, 900]]);
  assert.equal(anns[0].note, '8m fire-tender loop');
  assert.equal(anns[1].shape, 'circle');
  assert.deepEqual(anns[1].bboxNorm, [270, 370, 430, 530]);
  assert.equal(anns[1].note, 'Verify validity date');

  const crop = cropProofFromDocument({
    bytes: textPdf(),
    proofExcerpt: 'Permanent power approval pending',
    sourceLabel: 'BESCOM_NOC.pdf',
    totalPages: 5,
    agentId: 'sana',
    domain: 'noc_clearance',
    factKey: 'noc.electricity_bescom',
    hudHeadline: 'Permanent power pending',
    verdict: 'WATCH',
    annotations: anns,
  });
  assert.equal(crop.annotated, true);
  assert.equal(crop.annotationsCount, 3);
  assert.equal(crop.annotationNotes.length, 3);
  assert.equal(crop.annotationNotes[1], 'Approval stamp: Verify validity date');
  assert.equal(crop.totalPages, 5);
  assert.match(crop.sourceNote, /Cut from BESCOM_NOC\.pdf, Page 1 of 5, region y:\d+-\d+, x:\d+-\d+/);
  assert.deepEqual(crop.bytes.subarray(0, 8), pngMagic);

  // Auto mode still ignores GEMINI_API_KEY, while explicit provider='gemini_decisions' selects Carbon/Hydrogen.
  const onlyDecisionsEnv = { GEMINI_API_KEY: 'decisions-key-only' };
  assert.equal(resolveIntelReasoningConfig(onlyDecisionsEnv), null);
  assert.equal(getAvailableIntelProviders(onlyDecisionsEnv).gemini_decisions.configured, true);
  assert.equal(getAvailableIntelProviders(onlyDecisionsEnv).gemini_decisions.defaultModel, 'gemini-4-carbon');
  const pickedDefault = resolveIntelReasoningConfig(onlyDecisionsEnv, { providerOverride: 'gemini_decisions' });
  assert.equal(pickedDefault.provider, 'gemini_decisions');
  assert.equal(pickedDefault.apiKey, 'decisions-key-only');
  assert.equal(pickedDefault.model, 'gemini-4-carbon');
  const pickedHydrogen = resolveIntelReasoningConfig(onlyDecisionsEnv, { providerOverride: 'gemini_decisions', modelOverride: 'gemini-4-hydrogen' });
  assert.equal(pickedHydrogen.model, 'gemini-4-hydrogen');
});

test('plans_only mode relies strictly on Gemini Decisions API (no filename fallback) and skips brochures and non-plan assets', async t => {
  const dir = await temporary(t);
  const imageIdsDownloaded = [];
  const classifiedDocs = [];
  const reasoningDocLabels = [];
  // Cached rera-files CSV with a filename_rule row must be ignored; gemini_pdf_page1 rows are reused.
  await writeFile(path.join(dir, 'rera-files-cached.csv'), [
    'project_id,document_id,category_group,document_type,classification_method,status',
    `${PID},pdf-rule-ignored,Plans & Drawings,Floor Plan,filename_rule,ok`,
    `${PID},pdf-cached-plan,Plans & Drawings,Master Plan,gemini_pdf_page1,ok`,
  ].join('\n'));
  const cachedIdx = await loadClassifiedReraIndex(dir);
  assert.equal(cachedIdx.has('pdf-rule-ignored'), false);
  assert.equal(cachedIdx.get('pdf-cached-plan')?.documentType, 'Master Plan');
  await rm(path.join(dir, 'rera-files-cached.csv'));

  const detail = {
    project: {
      marketing_name: 'Plans Only Tower',
      tier: 'gold',
      total_units: 120,
      master_plan_image_id: 'mp-hero',
      master_plan_image_signed_url: '/api/public/images?id=mp-hero',
      satellite_image_latest_id: 'sat-skip',
      satellite_image_latest_signed_url: '/api/public/images?id=sat-skip',
      project_images: [
        { project_image_id: 'mp-img', image_type: 'master_plan', content_type: 'image/png', signed_url: '/api/public/images?id=mp-img' },
        { project_image_id: 'fp-proj', image_type: 'floor_plan', content_type: 'image/png', signed_url: '/api/public/images?id=fp-proj' },
        { project_image_id: 'am-skip', image_type: 'amenity', content_type: 'image/png', signed_url: '/api/public/images?id=am-skip' },
        { project_image_id: 'ext-skip', image_type: 'exterior_render', content_type: 'image/png', signed_url: '/api/public/images?id=ext-skip' },
        { project_image_id: 'elev-skip', image_type: 'tower_elevation', content_type: 'image/png', signed_url: '/api/public/images?id=elev-skip' },
        { project_image_id: 'broch-skip', image_type: 'brochure', content_type: 'image/png', signed_url: '/api/public/images?id=broch-skip' },
      ],
      project_documents: [
        { document_id: 'pdf-approved', document_label: 'RERA: Approved_plans.pdf', signed_url: '/api/public/images?id=pdf-approved', content_type: 'application/pdf', file_size_bytes: 2000 },
        { document_id: 'pdf-mystery', document_label: 'RERA: Mystery_Annexure_1.pdf', signed_url: '/api/public/images?id=pdf-mystery', content_type: 'application/pdf', file_size_bytes: 2000 },
        { document_id: 'pdf-gf', document_label: 'RERA: 5_Ground_F_Plan.pdf', signed_url: '/api/public/images?id=pdf-gf', content_type: 'application/pdf', file_size_bytes: 2000 },
        { document_id: 'pdf-brochure', document_label: 'RERA: Project_Brochure.pdf', signed_url: '/api/public/images?id=pdf-brochure', content_type: 'application/pdf', file_size_bytes: 2000 },
        { document_id: 'pdf-decoy-fp', document_label: 'RERA: Floor_Plan_Decoy.pdf', signed_url: '/api/public/images?id=pdf-decoy-fp', content_type: 'application/pdf', file_size_bytes: 2000 },
        { document_id: 'pdf-bs', document_label: 'RERA: Balance_Sheet.pdf', signed_url: '/api/public/images?id=pdf-bs', content_type: 'application/pdf', file_size_bytes: 2000 },
        { document_id: 'pdf-elev', document_label: 'RERA: Elevation_Drawing.pdf', signed_url: '/api/public/images?id=pdf-elev', content_type: 'application/pdf', file_size_bytes: 2000 },
        { document_id: 'pdf-broken', document_label: 'RERA: Empty_Annexure', signed_url: '/api/public/images?id=pdf-broken', content_type: 'application/octet-stream', file_size_bytes: 0 },
      ],
    },
    unit_types: [
      { unit_type_id: 'u1', unit_type_name: '3 BHK East', floor_plan_media: { floor_plan_image_id: 'unit-fp1', floor_plan_image_signed_url: '/api/public/images?id=unit-fp1', floor_plan_image_content_type: 'image/png' } },
    ],
  };

  // Without decisionClient and without cached Decisions CSV, must fail fast (no filename fallback!).
  const noDecAnalyzer = createProjectIntelAnalyzer({
    reportsDir: dir, verbose: false, requestDelayMs: 0,
    fetchImpl: async (url) => {
      if (new URL(url).pathname.includes('/projects/')) return Response.json(detail);
      return new Response(textPdf(), { headers: { 'content-type': 'application/pdf' } });
    },
    geminiCaller: async () => ({ inputTokens: 1, data: { findings: [] } }),
  });
  const noDecJob = noDecAnalyzer.start({ mode: 'plans_only', projectIds: [PID], domains: ['site', 'floor_plan', 'noc_legal'] });
  await noDecAnalyzer.waitFor(noDecJob.id);
  const noDecDone = noDecAnalyzer.get(noDecJob.id);
  assert.equal(noDecDone.status, 'failed');
  assert.match(noDecDone.error, /GEMINI_API_KEY.*Decisions API/i);

  const decMap = {
    'Approved_plans.pdf': ['Plans & Drawings', 'Master Plan'],
    'Mystery_Annexure_1.pdf': ['Plans & Drawings', 'Floor Plan'],
    '5_Ground_F_Plan.pdf': ['Plans & Drawings', 'Floor Plan'],
    'Project_Brochure.pdf': ['Technical & Project Specs', 'Project Brochure'],
    'Floor_Plan_Decoy.pdf': ['Technical & Project Specs', 'Project Brochure'],
    'Balance_Sheet.pdf': ['Taxes & Financials', 'Balance Sheet'],
    'Elevation_Drawing.pdf': ['Plans & Drawings', 'Elevation Drawing'],
  };

  const analyzer = createProjectIntelAnalyzer({
    reportsDir: dir,
    verbose: false,
    requestDelayMs: 0,
    decisionClient: {},
    reraClassifier: async (_c, { documentLabel }) => {
      const clean = documentLabel.replace(/^RERA:\s*/i, '');
      classifiedDocs.push(clean);
      const [categoryGroup, documentType] = decMap[clean] || ['Other Document', 'Other Document'];
      return { categoryGroup, documentType, confidence: 0.94, usage: { total_input_tokens: 40, total_output_tokens: 5 } };
    },
    imageClassifier: async () => ({ answers: { is_floor_plan: { noul: 0.97 } }, usage: { total_input_tokens: 15, total_output_tokens: 2 } }),
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/projects/')) return Response.json(detail);
      const id = u.searchParams.get('id');
      if (!id.startsWith('pdf-')) imageIdsDownloaded.push(id);
      return new Response(id.startsWith('pdf-') ? textPdf() : png(), {
        headers: { 'content-type': id.startsWith('pdf-') ? 'application/pdf' : 'image/png' },
      });
    },
    geoAnalyzer: async () => [],
    geminiCaller: async ({ systemInstruction, parts }) => {
      if (systemInstruction.includes('Chief Buyer-Advisory')) {
        return { inputTokens: 2, outputTokens: 2, data: { findings: [] } };
      }
      const header = String(parts[0] || '');
      const m = header.match(/Document Label:\s*(.+)/);
      if (m) reasoningDocLabels.push(m[1].trim());
      return {
        inputTokens: 5,
        outputTokens: 5,
        data: {
          findings: [{
            fact_key: 'plan.check',
            hud_headline: 'Plan zone marked',
            spoken_answer: 'Key circulation path and room spot checked.',
            verdict: 'GOOD',
            proof_worth_showing: true,
            bbox_norm: [100, 100, 700, 800],
            highlight_annotations: [{ shape: 'circle', center: [400, 400], radius: 90, label: 'Key spot', note: 'Verified on plan' }],
          }],
        },
      };
    },
  });

  const job = analyzer.start({ mode: 'plans_only', projectIds: [PID], domains: ['site', 'floor_plan', 'noc_legal'] });
  await analyzer.waitFor(job.id);
  const done = analyzer.get(job.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.mode, 'plans_only');
  assert.match(done.csvPath, /^agent-intelligence-plans-only-/);

  // All 7 non-empty PDFs were classified via Gemini Decisions API (0-byte pdf-broken skipped).
  assert.equal(classifiedDocs.length, 7);
  assert.equal(done.tokenUsage.decisions.calls, 8); // 7 PDFs + 1 unit floor plan image
  assert.equal(done.tokenUsage.decisions.totalTokens, 7 * 45 + 17);

  // Only Decisions-classified Master/Floor Plans went to reasoning — misleading filenames did NOT trick it!
  assert.deepEqual(new Set(reasoningDocLabels), new Set(['Approved_plans.pdf', 'Mystery_Annexure_1.pdf', '5_Ground_F_Plan.pdf']));
  const seenImgs = new Set(imageIdsDownloaded);
  for (const id of ['mp-hero', 'mp-img', 'fp-proj', 'unit-fp1']) {
    assert.ok(seenImgs.has(id), `Expected plans_only to inspect ${id}, got ${[...seenImgs].join(', ')}`);
  }
  for (const id of ['sat-skip', 'am-skip', 'ext-skip', 'elev-skip', 'broch-skip']) {
    assert.ok(!seenImgs.has(id), `Expected plans_only to skip ${id}, got ${[...seenImgs].join(', ')}`);
  }
  assert.equal(done.results.some(r => r.fact_key === 'noc.water_bwssb_missing'), false);
  assert.equal(done.results.some(r => r.fact_key === 'rera.document_inventory'), false);
  assert.equal(done.results.some(r => r.fact_key === 'rera.annexure_empty_or_broken'), false);
  const annotatedRow = done.results.find(r => r.proof_worth_showing);
  assert.ok(annotatedRow);
  const meta = JSON.parse(annotatedRow.structured_json);
  assert.deepEqual(meta.proof_annotation_notes, ['Key spot: Verified on plan']);

  // Server accepts mode='plans_only' with deep caps.
  const fake = { reportsDir: dir, start: (o) => ({ id: 'j3', status: 'running', ...o, results: [] }), get: () => null, cancel: () => null, getCsv: () => null, getProofFilePath: () => null };
  const server = createServer({ apiKey: '', intelAnalyzer: fake, reportsDir: dir });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'plans_only', maxDocsPerProject: 200, maxPlansPerProject: 50, maxPagesPerDoc: 100 }) })).status, 202);
});

test('tokenUsage breaks down reasoning (incl. thinking) and decisions tokens separately without double counting', async t => {
  const dir = await temporary(t);

  // 1) Gemini caller captures thoughtsTokenCount separately and reports totalTokenCount.
  const gemCaller = createGeminiJsonCaller({
    model: 'gemini-4-carbon',
    client: {
      models: {
        async generateContent() {
          return {
            text: '{"findings":[]}',
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 25, totalTokenCount: 165 },
          };
        },
      },
    },
  });
  const gemRes = await gemCaller({ parts: ['test'] });
  assert.equal(gemRes.inputTokens, 100);
  assert.equal(gemRes.outputTokens, 40);
  assert.equal(gemRes.reasoningTokens, 25);
  assert.equal(gemRes.totalTokens, 165);
  assert.equal(gemRes.role, 'reasoning');

  // 2) OpenAI/DeepSeek caller captures completion_tokens_details.reasoning_tokens without double counting.
  const oaiCaller = createOpenAiJsonCaller({
    apiKey: 'sk-test',
    model: 'gpt-6.2-astra',
    fetchImpl: async () => Response.json({
      model: 'gpt-6.2-astra',
      choices: [{ message: { content: '{"findings":[]}' } }],
      usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280, completion_tokens_details: { reasoning_tokens: 30 } },
    }),
  });
  const oaiRes = await oaiCaller({ parts: ['test'] });
  assert.equal(oaiRes.inputTokens, 200);
  assert.equal(oaiRes.outputTokens, 80);
  assert.equal(oaiRes.reasoningTokens, 30);
  assert.equal(oaiRes.totalTokens, 280);
  assert.equal(oaiRes.role, 'reasoning');

  // 3) Full analyzer job exposes tokenUsage.reasoning (with byModel) + tokenUsage.decisions (0 live calls) + combined total.
  // Also verifies plans_only streams batches without duplicating rows.
  const detail = {
    project: { marketing_name: 'Token Test Tower', tier: 'gold' },
    unit_types: [{ unit_type_id: 'u1', unit_type_name: '2 BHK', floor_plan_media: { floor_plan_image_id: 'fp1', floor_plan_image_signed_url: '/api/public/images?id=fp1', floor_plan_image_content_type: 'image/png' } }],
  };
  let callNum = 0;
  const analyzer = createProjectIntelAnalyzer({
    reportsDir: dir,
    verbose: false,
    requestDelayMs: 0,
    intelModel: 'gemini-4-carbon',
    fetchImpl: async (url) => {
      if (new URL(url).pathname.includes('/projects/')) return Response.json(detail);
      return new Response(png(), { headers: { 'content-type': 'image/png' } });
    },
    geoAnalyzer: async () => [],
    geminiCaller: async () => {
      callNum++;
      return {
        inputTokens: 100,
        outputTokens: 40,
        reasoningTokens: 25,
        totalTokens: 165,
        model: callNum === 1 ? 'gemini-4-carbon' : 'gemini-4-hydrogen',
        role: 'reasoning',
        data: { findings: [{ fact_key: `plan.item_${callNum}`, hud_headline: `Plan finding ${callNum}`, spoken_answer: 'Measured layout.', verdict: 'INFO' }] },
      };
    },
  });
  const job = analyzer.start({ mode: 'plans_only', projectIds: [PID], domains: ['floor_plan'] });
  await analyzer.waitFor(job.id);
  const done = analyzer.get(job.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.results.filter(r => r.fact_key === 'plan.item_1').length, 1);
  assert.equal(new Set(done.results.map(r => r.fact_id)).size, done.results.length);
  assert.equal(done.totalInputTokens, 100);
  assert.equal(done.totalOutputTokens, 40);
  assert.equal(done.tokenUsage.reasoning.calls, 1);
  assert.equal(done.tokenUsage.reasoning.reasoningTokens, 25);
  assert.equal(done.tokenUsage.reasoning.totalTokens, 165);
  assert.equal(done.tokenUsage.reasoning.byModel['gemini-4-carbon'].totalTokens, 165);
  assert.equal(done.tokenUsage.decisions.calls, 0);
  assert.equal(done.tokenUsage.decisions.totalTokens, 0);
  assert.equal(done.tokenUsage.totalTokens, 165);

  // Per-row CSV attribution & summary CSV rollup match exact billed total (deterministic rows stay 0).
  const aiRow = done.results.find(r => r.fact_key === 'plan.item_1');
  assert.equal(aiRow.token_model, 'gemini-4-carbon');
  assert.equal(aiRow.token_role, 'reasoning');
  assert.equal(aiRow.row_input_tokens, 100);
  assert.equal(aiRow.row_output_tokens, 40);
  assert.equal(aiRow.row_thinking_tokens, 25);
  assert.equal(aiRow.row_total_tokens, 165);
  assert.equal(aiRow.call_batch_rows, 1);
  assert.equal(aiRow.call_total_tokens, 165);
  const detRow = done.results.find(r => r.token_role === 'none');
  assert.ok(detRow);
  assert.equal(detRow.row_total_tokens, 0);
  const loadedCsv = await loadCompletedIntelFromCsv(path.join(dir, done.csvPath));
  assert.equal(loadedCsv.existingRows.reduce((acc, r) => acc + r.row_total_tokens, 0), 165);
  const summaryRows = buildProjectIntelSummaries(loadedCsv.existingRows);
  assert.equal(summaryRows[0].reasoning_total_tokens, 165);
  assert.equal(summaryRows[0].reasoning_thinking_tokens, 25);
  assert.equal(summaryRows[0].decisions_total_tokens, 0);
  assert.equal(summaryRows[0].combined_total_tokens, 165);
  assert.equal(summaryRows[0].reasoning_models, 'gemini-4-carbon');

  // Multi-row batch splits integer tokens with zero rounding drift across rows.
  const dir2 = await temporary(t);
  const multiAnalyzer = createProjectIntelAnalyzer({
    reportsDir: dir2,
    verbose: false,
    requestDelayMs: 0,
    intelModel: 'gemini-4-carbon',
    fetchImpl: async (url) => {
      if (new URL(url).pathname.includes('/projects/')) return Response.json(detail);
      return new Response(png(), { headers: { 'content-type': 'image/png' } });
    },
    geoAnalyzer: async () => [],
    geminiCaller: async () => ({
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 17,
      totalTokens: 167,
      model: 'gemini-4-carbon',
      role: 'reasoning',
      data: {
        findings: [
          { fact_key: 'plan.a', hud_headline: 'A', spoken_answer: 'One', verdict: 'INFO' },
          { fact_key: 'plan.b', hud_headline: 'B', spoken_answer: 'Two', verdict: 'INFO' },
          { fact_key: 'plan.c', hud_headline: 'C', spoken_answer: 'Three', verdict: 'INFO' },
        ],
      },
    }),
  });
  const mJob = multiAnalyzer.start({ mode: 'plans_only', projectIds: [PID], domains: ['floor_plan'] });
  await multiAnalyzer.waitFor(mJob.id);
  const mDone = multiAnalyzer.get(mJob.id);
  const batchRows = mDone.results.filter(r => r.token_role === 'reasoning');
  assert.equal(batchRows.length, 3);
  assert.equal(batchRows.reduce((s, r) => s + r.row_input_tokens, 0), 100);
  assert.equal(batchRows.reduce((s, r) => s + r.row_output_tokens, 0), 50);
  assert.equal(batchRows.reduce((s, r) => s + r.row_thinking_tokens, 0), 17);
  assert.equal(batchRows.reduce((s, r) => s + r.row_total_tokens, 0), 167);
  assert.ok(batchRows.every(r => r.call_batch_rows === 3 && r.call_total_tokens === 167));
});
