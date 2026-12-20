import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as mupdf from 'mupdf';
import {
  classifyReraByFilename,
  createReraAnalyzer,
  formatFileSize,
  reformatReraCsvFile,
  RERA_CSV_HEADERS,
} from '../src/gruha-rera-analyzer.js';
import { renderPdfFirstPageFromBuffer } from '../src/pdf-pages.js';
import { createServer } from '../src/server.js';

const PROJECT_1 = 'dbed64bc-8be0-50ff-b63d-ca62320070e8';
const PROJECT_2 = '984dada2-3556-5b84-a381-348bc87760a3';
const DOC_NOC = '9a8ff7ad-fca3-43db-b10a-b41988fac865';
const DOC_BROKEN = '43aca5b8-57ba-4b76-ac8a-8a4562ea99d2';
const DOC_AMBIGUOUS = '735236a3-85a7-43f8-98ef-9fa4adc863cb';
const DOC_CERT = '01a10fc1-cddd-7a34-a43f-155d2489280d';
const DOC_NON_RERA = '99999999-1111-4444-8888-1234567890ab';

function makeMinimalPdfBuffer() {
  const pdfDoc = new mupdf.PDFDocument();
  const page = pdfDoc.addPage([0, 0, 200, 200], 0, null, '');
  pdfDoc.insertPage(-1, page);
  const bytes = Buffer.from(pdfDoc.saveToBuffer('compress').asUint8Array());
  page.destroy();
  pdfDoc.destroy();
  return bytes;
}

test('formatFileSize formats raw byte counts into human-readable B, KB, and MB values', () => {
  assert.equal(formatFileSize(null), '');
  assert.equal(formatFileSize(undefined), '');
  assert.equal(formatFileSize(0), '0 B');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(156419), '152.8 KB');
  assert.equal(formatFileSize(1572864), '1.50 MB');
});

test('classifyReraByFilename maps files to plain-English Ops categoryGroup + documentType', () => {
  assert.deepEqual(
    { g: classifyReraByFilename('RERA: Fire_NOC.pdf')?.categoryGroup, t: classifyReraByFilename('RERA: Fire_NOC.pdf')?.documentType },
    { g: 'NOC & Clearances', t: 'Fire Safety NOC' },
  );
  assert.equal(classifyReraByFilename('RERA: 27_KGWA_na.jpeg')?.documentType, 'Groundwater NOC (KGWA)');
  assert.equal(classifyReraByFilename('RERA: Annexure_95_BESCOM_NOC.pdf')?.documentType, 'Electricity NOC (BESCOM)');
  assert.equal(classifyReraByFilename('RERA: Annexure_BESCOM_Payment_receipt.pdf')?.documentType, 'Payment / Fee Receipt');
  assert.equal(classifyReraByFilename('RERA: Water_NOC.pdf')?.documentType, 'Water & Sewage NOC (BWSSB)');
  assert.equal(classifyReraByFilename('RERA: Clarification_on_Water_Source.pdf')?.documentType, 'Water & Sewage NOC (BWSSB)');
  assert.equal(classifyReraByFilename('RERA: Property_Tax_Receipt.pdf')?.documentType, 'Property Tax Receipt');
  assert.equal(classifyReraByFilename('RERA: Water_Tax_Bill_2025.pdf')?.documentType, 'Water Tax / Bill');
  assert.equal(classifyReraByFilename('RERA: 1st_to_10th_floor_plan.pdf')?.documentType, 'Floor Plan');
  assert.equal(classifyReraByFilename('RERA: 11th_and_Terrace_Floor.pdf')?.documentType, 'Floor Plan');
  assert.equal(classifyReraByFilename('RERA: Annexure_82_Building_plan.pdf')?.documentType, 'Floor Plan');
  assert.equal(classifyReraByFilename('RERA: 3BHK_Unit_Plan.pdf')?.documentType, 'Individual Floor Plan');
  assert.equal(classifyReraByFilename('RERA: Individual_Floor_Plan_A1.pdf')?.documentType, 'Individual Floor Plan');
  assert.equal(classifyReraByFilename('RERA: OriginalSite_Plan.pdf')?.documentType, 'Master Plan');
  assert.equal(classifyReraByFilename('RERA: Annexure_113_Development_Plan.pdf')?.documentType, 'Master Plan');
  assert.equal(classifyReraByFilename('RERA: Godrej_Hosakote_Project-_STP_-_1030_KLD_-_Report.pdf')?.documentType, 'STP Drawing / Report');
  assert.equal(classifyReraByFilename('RERA: Annexure_R5_Sale_deed.pdf')?.documentType, 'Sale Deed');
  assert.equal(classifyReraByFilename('RERA: 1_EC_all_Sy_No.pdf')?.documentType, 'Encumbrance Certificate (EC)');
  assert.equal(classifyReraByFilename('RERA: 3_joint_katha.pdf')?.documentType, 'Khata / Khata Extract');
  assert.equal(classifyReraByFilename('RERA: 5_MR_of_Sy_no_209-3.pdf')?.documentType, 'Mutation Register (MR)');
  assert.equal(classifyReraByFilename('RERA: Balance_sheet_22_23.pdf')?.documentType, 'Balance Sheet');
  assert.equal(classifyReraByFilename('RERA: 8_Proforma_AFS_Updated.pdf')?.documentType, 'Agreement for Sale (ATS)');
  assert.equal(classifyReraByFilename('RERA: Form_B_Affidavit.pdf')?.documentType, 'Form B Affidavit');
  assert.equal(classifyReraByFilename('RERA: Annexure_81_Building_License.pdf')?.documentType, 'Building License');
  assert.equal(classifyReraByFilename('RERA: Annexure_R1_Structural_engineer_license_and_certificate.pdf')?.documentType, 'Structural Stability / Engineer Certificate');
  assert.equal(classifyReraByFilename('RERA: Annexure_85_Brochure_Not_Available.pdf')?.documentType, 'Not Applicable / Not Available');
  assert.equal(classifyReraByFilename('RERA: NA.pdf')?.documentType, 'Not Applicable / Not Available');
  assert.equal(classifyReraByFilename('RERA: RERA_Reply__1_.pdf')?.documentType, 'RERA Reply / Order');

  const broken = classifyReraByFilename('RERA: Area_Bifurcation.pdf', {
    contentType: 'text/html',
    fileSizeBytes: 0,
    source: 'project_documents',
  });
  assert.equal(broken?.categoryGroup, 'Broken / Empty File');
  assert.equal(broken?.documentType, 'Broken / Empty File');

  const cert = classifyReraByFilename('RERA: rera_certificate', {
    source: 'rera_sync',
    imageType: 'rera_certificate',
  });
  assert.equal(cert?.categoryGroup, 'RERA Registration');
  assert.equal(cert?.documentType, 'RERA Certificate');

  // Ambiguous filename returns null so Gemini AI fallback can inspect it
  assert.equal(classifyReraByFilename('RERA: Annexure_73.pdf', { contentType: 'application/pdf', fileSizeBytes: 12000 }), null);
});

test('renderPdfFirstPageFromBuffer renders page 1 image from an in-memory PDF buffer', () => {
  const pdfBytes = makeMinimalPdfBuffer();
  const rendered = renderPdfFirstPageFromBuffer(pdfBytes);
  assert.equal(rendered.encrypted, false);
  assert.equal(rendered.pageCount, 1);
  assert.ok(rendered.image);
  assert.ok(rendered.image.bytes.length > 0);
  assert.match(rendered.image.mimeType, /^image\/(png|jpeg)$/);
});

test('RERA analyzer categorizes via rules + Gemini AI fallback, formats file sizes in KB/MB, and reformats legacy CSVs', async () => {
  const reportsDir = await mkdtemp(path.join(os.tmpdir(), 'gruha-rera-test-'));
  const pdfBytes = makeMinimalPdfBuffer();
  const fetchCalls = [];
  const geminiCalls = [];

  const fetchImpl = async (url) => {
    const u = String(url);
    fetchCalls.push(u);

    if (u.includes('/api/public/projects/listing')) {
      const tier = new URL(u).searchParams.get('tier');
      if (tier === 'gold') {
        return {
          ok: true,
          async json() {
            return {
              tier: 'gold',
              items: [
                { project_id: PROJECT_1, project_name: 'ALPINE PYRAMID - IRIS', has_polygon: true },
                { project_id: PROJECT_2, project_name: 'No RERA Project', has_polygon: true },
              ],
              meta: { page: 1, pageSize: 50, total: 2, total_pages: 1, has_more: false },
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

    if (u.includes(`/api/public/projects/${PROJECT_1}`)) {
      return {
        ok: true,
        headers: new Headers({ ratelimit: 'limit=1200, remaining=1199, reset=3500' }),
        async json() {
          return {
            meta: { has_polygon: true },
            project: {
              project_name: 'ALPINE PYRAMID - IRIS',
              project_documents: [
                {
                  document_id: DOC_NOC,
                  project_document_id: 'pd-1',
                  content_type: 'application/pdf;charset=utf-8',
                  document_label: 'RERA: Fire_NOC.pdf',
                  file_size_bytes: 249836,
                  signed_url: '/api/public/images?t=fire_noc',
                },
                {
                  document_id: DOC_BROKEN,
                  project_document_id: 'pd-2',
                  content_type: 'text/html;charset=utf-8',
                  document_label: 'RERA: Area_Bifurcation.pdf',
                  file_size_bytes: 0,
                  signed_url: '/api/public/images?t=broken',
                },
                {
                  document_id: DOC_AMBIGUOUS,
                  project_document_id: 'pd-3',
                  content_type: 'application/pdf;charset=utf-8',
                  document_label: 'RERA: Annexure_73.pdf',
                  file_size_bytes: 1572864,
                  signed_url: '/api/public/images?t=annexure73',
                },
                {
                  document_id: DOC_NON_RERA,
                  project_document_id: 'pd-4',
                  content_type: 'application/pdf',
                  document_label: 'CENTURY KINDLE PHASE 1.pdf',
                  file_size_bytes: 100000,
                  signed_url: '/api/public/images?t=brochure',
                },
              ],
              project_images: [
                {
                  source: 'rera_sync',
                  image_type: 'rera_certificate',
                  document_id: DOC_CERT,
                  project_image_id: 'pi-cert',
                  content_type: 'application/pdf',
                  signed_url: '/api/public/images?t=rera_cert',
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
        headers: new Headers({ ratelimit: 'limit=1200, remaining=1198, reset=3499' }),
        async json() {
          return {
            meta: { has_polygon: true },
            project: {
              project_name: 'No RERA Project',
              project_documents: [],
              project_images: [],
            },
          };
        },
      };
    }

    if (
      u.includes('/api/public/images?t=annexure73')
      || u.includes('/api/public/images?t=fire_noc')
      || u.includes('/api/public/images?t=rera_cert')
    ) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/pdf' }),
        async arrayBuffer() {
          return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
        },
      };
    }

    throw new Error(`Unexpected URL: ${u}`);
  };

  const mockClient = {
    decisions: {
      async create(request) {
        geminiCalls.push(request);
        assert.equal(request.questions.rera_category.type, 'choice');
        const promptText = request.input[0]?.text ?? '';
        let choice = 'balance_sheet';
        if (promptText.includes('Fire_NOC')) choice = 'fire_noc';
        else if (promptText.includes('rera_certificate')) choice = 'rera_certificate';
        return {
          answers: {
            rera_category: {
              type: 'choice',
              choice,
              confidence: 0.91,
              probabilities: { [choice]: 0.91 },
            },
          },
          usage: { total_input_tokens: 510, total_output_tokens: 0 },
        };
      },
    },
  };

  const reraAnalyzer = createReraAnalyzer({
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
    reraAnalyzer,
    projectsAnalyzer: { reportsDir },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    // 1. Default mode ('ai_all'): inspects EVERY non-broken RERA file via Gemini Decisions API
    const startRes = await fetch(`${base}/v1/rera/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 202);
    const { id } = await startRes.json();

    let job;
    for (let i = 0; i < 40; i++) {
      job = await fetch(`${base}/v1/rera/analyze/${id}`).then((r) => r.json());
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(job.status, 'completed');
    assert.equal(job.classificationMode, 'ai_all');
    assert.match(job.csvFileName, /^rera-files-/);
    assert.equal(job.projectsTotal, 2);
    assert.equal(job.projectsCompleted, 2);
    assert.equal(job.filesDiscovered, 4);
    assert.equal(job.filesProcessed, 4);
    assert.equal(job.filesClassifiedByRule, 1); // Only 0-byte Area_Bifurcation.pdf
    assert.equal(job.filesClassifiedByAi, 3); // Fire_NOC, Annexure_73, and rera_certificate
    assert.equal(job.totalInputTokens, 1530);
    assert.equal(geminiCalls.length, 3);
    assert.equal(job.categorySummary.groupCounts['NOC & Clearances'], 1);
    assert.equal(job.categorySummary.groupCounts['Broken / Empty File'], 1);
    assert.equal(job.categorySummary.groupCounts['RERA Registration'], 1);
    assert.equal(job.categorySummary.groupCounts['Taxes & Financials'], 1);
    assert.equal(job.categorySummary.typeCounts['Balance Sheet'], 1);
    assert.equal(job.categorySummary.typeCounts['Fire Safety NOC'], 1);
    assert.equal(job.categorySummary.projectsWithReraFiles, 1);
    assert.equal(job.categorySummary.projectsWithNoReraFiles, 1);

    // Non-RERA brochure document should be excluded
    assert.equal(job.results.some((r) => r.documentId === DOC_NON_RERA), false);

    // Verify paginated API, CSV export, file proxy, and report isolation
    const page1 = await fetch(`${base}/v1/rera/analyze/${id}?page=1&pageSize=2`).then((r) => r.json());
    assert.equal(page1.results.length, 2);
    assert.equal(page1.pagination.totalItems, 4);
    assert.equal(page1.pagination.totalPages, 2);

    const csvRes = await fetch(`${base}/v1/rera/analyze/${id}?format=csv`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.match(csvText, new RegExp(`^${RERA_CSV_HEADERS.join(',')}`));
    assert.match(csvText, new RegExp(`${DOC_NOC}.*NOC & Clearances,Fire Safety NOC,244\\.0 KB,application/pdf,project_documents,0\\.91,gemini_pdf_page1`));
    assert.match(csvText, new RegExp(`${DOC_AMBIGUOUS}.*Taxes & Financials,Balance Sheet,1\\.50 MB,application/pdf,project_documents,0\\.91,gemini_pdf_page1`));
    assert.match(csvText, new RegExp(`${PROJECT_2}.*,no_rera_files,`));

    const reraReports = await fetch(`${base}/v1/rera/reports`).then((r) => r.json());
    assert.equal(reraReports.reports.length, 1);
    assert.equal(reraReports.reports[0].fileName, job.csvFileName);

    const projectReports = await fetch(`${base}/v1/projects/reports`).then((r) => r.json());
    assert.equal(projectReports.reports.length, 0);

    const fileProxyRes = await fetch(`${base}/v1/rera/files/${DOC_NOC}`);
    assert.equal(fileProxyRes.status, 200);
    assert.equal(fileProxyRes.headers.get('content-type'), 'application/pdf');

    // Resume skips BOTH projects with 0 detail API calls and 0 Gemini calls
    const callsBeforeResume = fetchCalls.length;
    const resumedStart = await fetch(`${base}/v1/rera/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resumeCsv: job.csvFileName }),
    }).then((r) => r.json());

    let resumedJob;
    for (let i = 0; i < 40; i++) {
      resumedJob = await fetch(`${base}/v1/rera/analyze/${resumedStart.id}`).then((r) => r.json());
      if (resumedJob.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(resumedJob.status, 'completed');
    assert.equal(resumedJob.projectsSkippedCached, 2);
    assert.equal(resumedJob.filesSkippedCached, 4);
    assert.equal(geminiCalls.length, 3);
    assert.equal(resumedJob.categorySummary.projectsWithReraFiles, 1);
    assert.equal(resumedJob.categorySummary.projectsWithNoReraFiles, 1);
    assert.equal(fetchCalls.slice(callsBeforeResume).some((u) => u.includes(`/api/public/projects/${PROJECT_1}`) || u.includes(`/api/public/projects/${PROJECT_2}`)), false);

    // 2. Hybrid mode only sends ambiguous files to Gemini, and resuming that CSV in 'ai_all' re-verifies rule rows
    geminiCalls.length = 0;
    const hybridStart = await fetch(`${base}/v1/rera/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ classificationMode: 'hybrid' }),
    }).then((r) => r.json());

    let hybridJob;
    for (let i = 0; i < 40; i++) {
      hybridJob = await fetch(`${base}/v1/rera/analyze/${hybridStart.id}`).then((r) => r.json());
      if (hybridJob.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(hybridJob.status, 'completed');
    assert.equal(hybridJob.filesClassifiedByRule, 3);
    assert.equal(hybridJob.filesClassifiedByAi, 1);
    assert.equal(geminiCalls.length, 1);

    geminiCalls.length = 0;
    const upgradeAiStart = await fetch(`${base}/v1/rera/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resumeCsv: hybridJob.csvFileName, classificationMode: 'ai_all' }),
    }).then((r) => r.json());

    let upgradedJob;
    for (let i = 0; i < 40; i++) {
      upgradedJob = await fetch(`${base}/v1/rera/analyze/${upgradeAiStart.id}`).then((r) => r.json());
      if (upgradedJob.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(upgradedJob.status, 'completed');
    assert.equal(upgradedJob.filesSkippedCached, 2); // Annexure_73 (already gemini_*) + Area_Bifurcation (broken)
    assert.equal(upgradedJob.filesClassifiedByAi, 2); // Fire_NOC + rera_certificate re-verified by Gemini
    assert.equal(geminiCalls.length, 2);
    assert.equal(upgradedJob.results.length, 4); // No duplicate rows after upgrading rule rows to AI

    // Check legacy CSV reformat upgrades old columns to plain-English Ops schema with KB/MB file_size
    const legacyCsv = path.join(reportsDir, 'legacy-rera.csv');
    await writeFile(
      legacyCsv,
      [
        'project_id,project_name,tier,has_polygon,document_id,project_document_id,document_label,source,content_type,file_size_bytes,rera_category,confidence,classification_method,matched_rule,input_tokens,status,error',
        `${PROJECT_1},ALPINE PYRAMID - IRIS,gold,true,${DOC_NOC},pd-1,RERA: Annexure_BESCOM_Payment_receipt.pdf,project_documents,application/pdf,168537,NOC_AND_CLEARANCES,0.95,filename_rule,noc_or_clearance,0,ok,`,
        `${PROJECT_1},ALPINE PYRAMID - IRIS,gold,true,${DOC_AMBIGUOUS},pd-3,RERA: Annexure_73.pdf,project_documents,application/pdf,2097152,FINANCIALS_AND_TAX,0.9,gemini_pdf_page1,,510,ok,`,
      ].join('\r\n') + '\r\n',
      'utf8',
    );
    const reformatted = await reformatReraCsvFile(legacyCsv);
    assert.equal(reformatted.totalFiles, 2);
    const upgradedText = await readFile(legacyCsv, 'utf8');
    assert.match(upgradedText, new RegExp(`^${RERA_CSV_HEADERS.join(',')}`));
    assert.match(upgradedText, /Taxes & Financials,Payment \/ Fee Receipt,164\.6 KB/);
    assert.match(upgradedText, /Taxes & Financials,Financial Statement,2\.00 MB/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(reportsDir, { recursive: true, force: true });
  }
});
