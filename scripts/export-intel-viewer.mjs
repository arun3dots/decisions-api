import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapeCsvCell, parseCsv } from '../src/gruha-projects-analyzer.js';

function resolveLocalProofPaths(proofRef, reportsDir) {
  const clean = String(proofRef || '').trim().replaceAll('\\', '/');
  if (!clean) return null;
  const relFromReports = clean.startsWith('reports/') ? clean.slice('reports/'.length) : clean;
  const absPath = path.isAbsolute(clean)
    ? path.resolve(clean)
    : path.resolve(process.cwd(), clean);
  const relPosix = path.relative(reportsDir, absPath).split(path.sep).join('/');
  return {
    absPath,
    fileUrl: pathToFileURL(absPath).href,
    relFromReports: relPosix.startsWith('..') ? relFromReports : relPosix,
  };
}

function escapeExcelFormulaString(value) {
  return String(value ?? '').replaceAll('"', '""');
}

function buildExcelCsv(headers, rows, reportsDir) {
  const refIdx = headers.indexOf('proof_image_ref');
  const outHeaders = [...headers, 'proof_image_link'];
  const lines = [outHeaders.map(escapeCsvCell).join(',')];

  for (const row of rows) {
    const ref = refIdx >= 0 ? row[refIdx] : '';
    const resolved = resolveLocalProofPaths(ref, reportsDir);
    const linkFormula = resolved
      ? `=HYPERLINK("${escapeExcelFormulaString(resolved.fileUrl)}", "View Proof (${path.extname(resolved.absPath).slice(1).toUpperCase()})")`
      : '';
    lines.push([...row, linkFormula].map(escapeCsvCell).join(','));
  }

  // UTF-8 BOM lets Microsoft Excel render characters like "·" and "₹" correctly.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function buildHtmlViewer({ title, csvFileName, headers, records }) {
  const safeJson = JSON.stringify({ title, csvFileName, headers, records })
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f5f6f8;
      --panel: #ffffff;
      --border: #d9dfe8;
      --text: #111827;
      --muted: #5b6677;
      --accent: #2563eb;
      --accent-soft: #eff6ff;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); }
    header { position: sticky; top: 0; z-index: 20; background: var(--panel); border-bottom: 1px solid var(--border); padding: 12px 18px; display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: center; }
    header h1 { margin: 0; font-size: 16px; font-weight: 700; margin-right: auto; }
    header small { color: var(--muted); font-weight: 400; display: block; font-size: 12px; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    input[type="search"], select { border: 1px solid var(--border); border-radius: 7px; padding: 6px 10px; font-size: 13px; background: #fff; color: var(--text); }
    input[type="search"] { min-width: 220px; }
    label.chk { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text); }
    .pill { background: var(--accent-soft); color: #1d4ed8; font-weight: 600; font-size: 12px; padding: 5px 10px; border-radius: 999px; }
    main { padding: 14px 18px 40px; }
    .table-wrap { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; overflow: auto; max-height: calc(100vh - 118px); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    thead th { position: sticky; top: 0; background: #f8fafc; border-bottom: 1px solid var(--border); text-align: left; padding: 9px 10px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); white-space: nowrap; }
    tbody td { border-bottom: 1px solid #eef2f6; padding: 9px 10px; vertical-align: top; }
    tbody tr:hover { background: #f8fbff; }
    .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; color: #334155; }
    .badge { display: inline-block; padding: 2px 7px; border-radius: 6px; font-size: 11px; font-weight: 700; background: #e2e8f0; color: #334155; }
    .badge.good { background: #dcfce7; color: #166534; }
    .badge.watch { background: #fef3c7; color: #92400e; }
    .badge.risk { background: #fee2e2; color: #991b1b; }
    .badge.missing { background: #f3e8ff; color: #6b21a8; }
    .badge.agent { background: #e0e7ff; color: #3730a3; text-transform: capitalize; }
    .headline { font-weight: 600; margin-bottom: 3px; }
    .answer { color: #334155; line-height: 1.45; max-width: 440px; }
    .verify { color: #7c2d12; font-size: 12px; margin-top: 4px; }
    .proof-btn { display: inline-flex; flex-direction: column; align-items: flex-start; gap: 4px; background: none; border: 1px solid var(--border); border-radius: 8px; padding: 5px; cursor: pointer; color: var(--accent); text-align: left; }
    .proof-btn:hover { border-color: var(--accent); background: var(--accent-soft); }
    .proof-btn img { width: 120px; height: 74px; object-fit: cover; border-radius: 5px; display: block; background: #eef2f6; }
    .proof-btn span { font-size: 11.5px; font-weight: 600; text-decoration: underline; }
    .direct-link { display: inline-block; margin-top: 3px; font-size: 11px; color: var(--muted); word-break: break-all; }
    .lightbox { position: fixed; inset: 0; z-index: 100; background: rgba(15, 23, 42, 0.88); display: flex; flex-direction: column; padding: 18px; }
    .lightbox[hidden] { display: none; }
    .lb-top { display: flex; align-items: center; gap: 10px; color: #f8fafc; margin-bottom: 12px; flex-wrap: wrap; }
    .lb-title { font-weight: 700; font-size: 15px; margin-right: auto; }
    .lb-btn { border: 1px solid rgba(255,255,255,0.28); background: rgba(255,255,255,0.1); color: #fff; padding: 6px 12px; border-radius: 7px; font-size: 13px; cursor: pointer; text-decoration: none; }
    .lb-btn:hover { background: rgba(255,255,255,0.22); }
    .lb-stage { flex: 1; display: flex; align-items: center; justify-content: center; overflow: auto; min-height: 0; background: rgba(2,6,23,0.45); border-radius: 10px; padding: 12px; }
    .lb-stage img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 6px; background: #fff; transition: transform 0.15s ease; }
    .lb-stage.zoomed { align-items: flex-start; justify-content: flex-start; }
    .lb-stage.zoomed img { max-width: none; max-height: none; cursor: zoom-out; }
    .lb-meta { margin-top: 10px; background: rgba(15,23,42,0.92); color: #e2e8f0; border: 1px solid rgba(255,255,255,0.14); border-radius: 9px; padding: 10px 14px; font-size: 13px; line-height: 1.5; }
    .lb-meta strong { color: #fff; }
    .lb-meta .sub { color: #94a3b8; font-size: 12px; margin-top: 3px; }
  </style>
</head>
<body>
  <header>
    <h1>${title.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}<small id="subtitle"></small></h1>
    <div class="controls">
      <input id="q" type="search" placeholder="Search headline, answer, fact_key, doc…">
      <select id="agent"><option value="">All agents</option></select>
      <select id="domain"><option value="">All domains</option></select>
      <select id="verdict"><option value="">All verdicts</option></select>
      <label class="chk"><input id="proofs-only" type="checkbox"> Proofs only</label>
      <span class="pill" id="count"></span>
    </div>
  </header>
  <main>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Verdict / Agent</th>
            <th>Domain / Fact Key</th>
            <th>Entity / Page</th>
            <th>Insight</th>
            <th>Proof Image (click to view)</th>
          </tr>
        </thead>
        <tbody id="tbody"></tbody>
      </table>
    </div>
  </main>

  <div class="lightbox" id="lightbox" hidden role="dialog" aria-modal="true" aria-label="Proof image viewer">
    <div class="lb-top">
      <div class="lb-title" id="lb-title"></div>
      <button class="lb-btn" id="lb-prev" type="button">← Prev</button>
      <button class="lb-btn" id="lb-next" type="button">Next →</button>
      <button class="lb-btn" id="lb-zoom" type="button">Full size</button>
      <a class="lb-btn" id="lb-open" href="#" target="_blank" rel="noopener">Open file ↗</a>
      <button class="lb-btn" id="lb-close" type="button">Close (Esc)</button>
    </div>
    <div class="lb-stage" id="lb-stage"><img id="lb-img" alt=""></div>
    <div class="lb-meta" id="lb-meta"></div>
  </div>

  <script id="data" type="application/json">${safeJson}</script>
  <script>
    const payload = JSON.parse(document.getElementById('data').textContent);
    const records = payload.records;
    document.getElementById('subtitle').textContent = payload.csvFileName + ' · ' + records.length + ' rows · ' + records.filter(r => r._proofRel).length + ' proof images';

    const elQ = document.getElementById('q');
    const elAgent = document.getElementById('agent');
    const elDomain = document.getElementById('domain');
    const elVerdict = document.getElementById('verdict');
    const elProofs = document.getElementById('proofs-only');
    const elCount = document.getElementById('count');
    const elBody = document.getElementById('tbody');

    const fillSelect = (el, values) => {
      for (const v of [...new Set(values.filter(Boolean))].sort()) {
        const opt = document.createElement('option');
        opt.value = v; opt.textContent = v;
        el.append(opt);
      }
    };
    fillSelect(elAgent, records.map(r => r.agent_id));
    fillSelect(elDomain, records.map(r => r.domain));
    fillSelect(elVerdict, records.map(r => r.verdict));

    let filtered = records;
    let proofIndices = [];
    let currentProofPos = -1;

    function openLightbox(record) {
      const pos = proofIndices.indexOf(record);
      if (pos === -1) return;
      currentProofPos = pos;
      const lb = document.getElementById('lightbox');
      const img = document.getElementById('lb-img');
      const stage = document.getElementById('lb-stage');
      stage.classList.remove('zoomed');
      document.getElementById('lb-zoom').textContent = 'Full size';
      img.src = record._proofRel;
      img.alt = record.proof_caption || record.hud_headline || 'Proof image';
      document.getElementById('lb-title').textContent = '[' + record.verdict + '] ' + record.hud_headline + ' (' + (pos + 1) + '/' + proofIndices.length + ')';
      document.getElementById('lb-open').href = record._proofRel;
      const meta = document.getElementById('lb-meta');
      meta.textContent = '';
      const p1 = document.createElement('div');
      const b = document.createElement('strong'); b.textContent = record.agent_id.toUpperCase() + ' · ' + record.domain + ' · ' + record.fact_key;
      p1.append(b, document.createTextNode(' — ' + (record.spoken_answer || '')));
      const p2 = document.createElement('div'); p2.className = 'sub';
      p2.textContent = [record.entity_label, record.source_page ? 'Page ' + record.source_page : '', record.proof_caption ? 'Caption: ' + record.proof_caption : '', record.proof_excerpt ? 'Excerpt: "' + record.proof_excerpt + '"' : ''].filter(Boolean).join(' · ');
      meta.append(p1, p2);
      lb.hidden = false;
    }

    function stepLightbox(delta) {
      if (!proofIndices.length || currentProofPos < 0) return;
      const next = (currentProofPos + delta + proofIndices.length) % proofIndices.length;
      openLightbox(proofIndices[next]);
    }

    document.getElementById('lb-close').onclick = () => { document.getElementById('lightbox').hidden = true; };
    document.getElementById('lb-prev').onclick = () => stepLightbox(-1);
    document.getElementById('lb-next').onclick = () => stepLightbox(1);
    document.getElementById('lb-zoom').onclick = () => {
      const zoomed = document.getElementById('lb-stage').classList.toggle('zoomed');
      document.getElementById('lb-zoom').textContent = zoomed ? 'Fit screen' : 'Full size';
    };
    document.getElementById('lb-stage').onclick = (e) => { if (e.target.id === 'lb-stage') document.getElementById('lightbox').hidden = true; };
    document.getElementById('lb-img').onclick = () => document.getElementById('lb-zoom').click();
    window.addEventListener('keydown', (e) => {
      if (document.getElementById('lightbox').hidden) return;
      if (e.key === 'Escape') document.getElementById('lightbox').hidden = true;
      else if (e.key === 'ArrowRight') stepLightbox(1);
      else if (e.key === 'ArrowLeft') stepLightbox(-1);
    });

    function render() {
      const q = elQ.value.trim().toLowerCase();
      const agent = elAgent.value;
      const domain = elDomain.value;
      const verdict = elVerdict.value;
      const proofsOnly = elProofs.checked;

      filtered = records.filter(r =>
        (!agent || r.agent_id === agent) &&
        (!domain || r.domain === domain) &&
        (!verdict || r.verdict === verdict) &&
        (!proofsOnly || Boolean(r._proofRel)) &&
        (!q || (r._search.includes(q)))
      );
      proofIndices = filtered.filter(r => r._proofRel);
      elCount.textContent = filtered.length + ' shown · ' + proofIndices.length + ' proofs';

      const frag = document.createDocumentFragment();
      filtered.forEach((r, i) => {
        const tr = document.createElement('tr');
        const tdNum = document.createElement('td'); tdNum.className = 'mono'; tdNum.textContent = String(i + 1);
        const tdVer = document.createElement('td');
        const vb = document.createElement('span'); vb.className = 'badge ' + String(r.verdict || '').toLowerCase(); vb.textContent = r.verdict + ' · S' + r.severity;
        const ab = document.createElement('span'); ab.className = 'badge agent'; ab.style.marginLeft = '4px'; ab.textContent = r.agent_id;
        tdVer.append(vb, ab);

        const tdDom = document.createElement('td');
        const d1 = document.createElement('div'); d1.className = 'mono'; d1.style.fontWeight = '700'; d1.textContent = r.domain;
        const d2 = document.createElement('div'); d2.className = 'mono'; d2.textContent = r.fact_key;
        tdDom.append(d1, d2);

        const tdEnt = document.createElement('td');
        const e1 = document.createElement('div'); e1.textContent = r.entity_label || r.entity_type;
        const e2 = document.createElement('div'); e2.className = 'mono'; e2.textContent = [r.source_type, r.source_page ? 'p.' + r.source_page : ''].filter(Boolean).join(' · ');
        tdEnt.append(e1, e2);

        const tdIns = document.createElement('td');
        const h = document.createElement('div'); h.className = 'headline'; h.textContent = r.hud_headline;
        const a = document.createElement('div'); a.className = 'answer'; a.textContent = r.spoken_answer;
        tdIns.append(h, a);
        if (r.buyer_verify_q) {
          const vq = document.createElement('div'); vq.className = 'verify'; vq.textContent = 'Verify: ' + r.buyer_verify_q;
          tdIns.append(vq);
        }

        const tdImg = document.createElement('td');
        if (r._proofRel) {
          const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'proof-btn';
          const img = document.createElement('img'); img.loading = 'lazy'; img.src = r._proofRel; img.alt = r.proof_caption || r.hud_headline;
          const lbl = document.createElement('span'); lbl.textContent = 'Open in viewer';
          btn.append(img, lbl);
          btn.onclick = () => openLightbox(r);
          tdImg.append(btn);
          const link = document.createElement('a'); link.className = 'direct-link'; link.href = r._proofRel; link.target = '_blank'; link.rel = 'noopener'; link.textContent = r.proof_image_ref;
          tdImg.append(link);
        } else {
          tdImg.textContent = '—';
          tdImg.style.color = '#94a3b8';
        }

        tr.append(tdNum, tdVer, tdDom, tdEnt, tdIns, tdImg);
        frag.append(tr);
      });
      elBody.textContent = '';
      elBody.append(frag);
    }

    for (const el of [elQ, elAgent, elDomain, elVerdict, elProofs]) {
      el.addEventListener(el.type === 'search' ? 'input' : 'change', render);
    }
    render();
  </script>
</body>
</html>`;
}

async function main() {
  const inputArg = process.argv[2];
  if (!inputArg) {
    throw new Error('Usage: node scripts/export-intel-viewer.mjs <path-to-agent-intelligence.csv>');
  }
  const csvPath = path.resolve(process.cwd(), inputArg);
  const reportsDir = path.dirname(csvPath);
  const baseName = path.basename(csvPath, '.csv');
  const raw = await readFile(csvPath, 'utf8');
  const parsed = parseCsv(raw);
  if (parsed.length === 0) throw new Error('CSV is empty');

  const headers = parsed[0].map((h) => h.trim());
  const dataRows = parsed.slice(1).filter((r) => r.some((c) => String(c || '').trim() !== ''));
  const refIdx = headers.indexOf('proof_image_ref');

  const records = dataRows.map((cells) => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cells[i] ?? ''; });
    const resolved = refIdx >= 0 ? resolveLocalProofPaths(cells[refIdx], reportsDir) : null;
    obj._proofRel = resolved?.relFromReports || '';
    obj._search = [obj.fact_id, obj.fact_key, obj.domain, obj.agent_id, obj.entity_label, obj.hud_headline, obj.spoken_answer, obj.buyer_verify_q, obj.proof_excerpt, obj.proof_caption]
      .join(' ')
      .toLowerCase();
    return obj;
  });

  const projectNames = [...new Set(records.map((r) => r.project_name).filter(Boolean))];
  const title = projectNames.length === 1
    ? `${projectNames[0]} — Multi-Agent Intelligence & Visual Proofs`
    : 'Multi-Agent Intelligence & Visual Proofs Viewer';

  const htmlPath = path.join(reportsDir, `${baseName}-viewer.html`);
  const excelCsvPath = path.join(reportsDir, `${baseName}-excel.csv`);

  await writeFile(htmlPath, buildHtmlViewer({ title, csvFileName: path.basename(csvPath), headers, records }), 'utf8');
  await writeFile(excelCsvPath, buildExcelCsv(headers, dataRows, reportsDir), 'utf8');

  console.log(`Generated HTML viewer: ${htmlPath}`);
  console.log(`Generated Excel CSV:   ${excelCsvPath}`);
  console.log(`Rows: ${records.length} | Linked proof images: ${records.filter((r) => r._proofRel).length}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
