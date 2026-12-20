# Gruha Plan Finder

A Node.js service and browser interface for searching Gruha floor-plan images with Google's [Gemini Decisions API](https://aistudio.google.com/docs/decisions-api). It currently connects to the single public project supplied for testing. Search results appear while the scan runs and are ranked by match probability.

## Run locally

Requires Node.js 20+ and a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).

```powershell
npm install
$env:GEMINI_API_KEY = "your-key"
npm start
```

Open <http://127.0.0.1:3000>. The server binds to localhost by default; `HOST` and `PORT` can be changed. You can also copy `.env.example` to `.env` and fill in the values; the server loads it automatically. Keep the Gemini key on the server, not in browser code or source control. Set `GRUHA_PROJECT_ID` to inspect another public project; the supplied AXIS OAKLYN project is the default.

## What the public Gruha APIs provide

The [project detail endpoint](https://beta.app.gruha.ai/api/public/projects/4bef0d0e-3496-5fdd-a478-b91fba7d05d2?unit_limit=10&unit_offset=0) contains floor-plan images in `project.floor_plan_images` and, for some projects, `unit_types[].floor_plan_media`. The adapter in [`src/gruha-catalog.js`](src/gruha-catalog.js) extracts those images. It fetches them server-side and serves a local image route for the browser. The original signed image links reject requests without a Gruha `Origin` or `Referer`, so Gemini receives the fetched bytes inline rather than the signed URL.

The [projects listing endpoint](https://beta.app.gruha.ai/api/public/projects/listing?tier=gold&page=1&pageSize=50) returns project records and thumbnail images, capped at 50 per page (`pageSize=50`), and paginates each tier (`gold`, `silver`, `copper`, `pre_launch`) via `tier`, `page`, and `pageSize` until `meta.has_more === false` (covering all ~1,120 projects). The single-project floor-plan search defaults to `GRUHA_PROJECT_ID` unless `LOCAL_PLANS_DIRS` or `FLOOR_PLANS_API_URL` is configured.

If a dedicated floor-plan API becomes available, set `FLOOR_PLANS_API_URL` to use the generic paginated adapter in [`src/catalog.js`](src/catalog.js). It expects an array of image records or an `items`/`data`/`results` response, with HTTPS image URLs. The optional `FLOOR_PLANS_API_TOKEN` sends bearer authentication.

## Local folders & Google Drive sync (Images + PDFs)

To browse and analyze local floor-plan folders (`.jpg`, `.png`, `.webp`, and multi-page `.pdf` brochures/plans) together with synced Google Drive folders:

1. Sync one or more project folders from Google Drive using the `gdrive` plugin CLI (with automatic rate-limit retry):

```powershell
npm run sync-drive -- --folder 1KULU1uoDLiIUvJqfQmpyRm915YlExrOy --projects AAKRITI_EMERALD,ADARSH_LUMINA --out data/drive-99A
```

Pass `--limit 0` (or omit `--projects` with `--limit 10`) to pull more projects from the Drive folder.

2. Point `LOCAL_PLANS_DIRS` in `.env` at one or more semicolon-separated folders:

```env
LOCAL_PLANS_DIRS=D:\plan;D:\workspace\gruha\decisions-api\data\drive-99A
LOCAL_PDF_MAX_PAGES=30
```

Each PDF is rendered once per page to cached PNGs in `.cache/pdf-pages/` via [`src/pdf-pages.js`](src/pdf-pages.js) so every page appears in the gallery and can be independently scored.

3. Run the **Quality Audit** directly in the web UI (`Run quality audit` → **Quality audit** tab) to filter out non-floor-plans (`is_floor_plan = false`), hide combined multi-plan sheets, filter by readability (`0–2`), and export CSV/JSON — or run it headlessly from the CLI:

```powershell
npm run analyze -- --out reports/analysis
```

## Gruha Projects Batch Analyzer (`beta.app.gruha.ai`)

Use the **Analyze all projects** button on the home page (or `POST /v1/projects/analyze-all`) to evaluate `project.project_images` (such as `master_plan`, `amenity`, `exterior_render`, and `tower_elevation`) across all tiers via `https://beta.app.gruha.ai/api/public/projects/listing?tier=<tier>&page=<p>&pageSize=50`:

1. Paginates through `gold`, `silver`, `copper`, and `pre_launch` until `meta.has_more === false` to collect all project IDs.
2. Iterates project by project through `GET /api/public/projects/{project_id}?unit_limit=50&unit_offset=0`, extracting supported image MIME types from `project.project_images`, `project.floor_plan_images`, and `unit_types[].floor_plan_media` (skipping PDF attachments such as `rera_certificate` and `brochure`).
3. Evaluates each image with `gemini-decision-1` for `is_floor_plan`, `clear_single_image`, `multiple_plans_combined`, `poor_quality`, and `visual_quality` (`0–2`), computing deterministic ops columns `quality_verdict` (`GOOD_QUALITY`, `BAD_QUALITY`, `NEEDS_REVIEW`) and `ops_category` (`FLOOR_PLAN_GOOD_SINGLE`, `FLOOR_PLAN_BAD_QUALITY`, `FLOOR_PLAN_MULTIPLE_COMBINED`, `FLOOR_PLAN_NEEDS_REVIEW`, `NOT_FLOOR_PLAN`).
4. Persists rows incrementally to `reports/projects-analysis-<timestamp>-<id>.csv` including `project_id` and `image_id`, and supports paginated browsing plus CSV/JSON download via `/v1/projects/analyze-all/:id`. Optionally set `GRUHA_SESSION_COOKIE` in `.env` (never commit `.env`) to bypass the anonymous 300/hr rate limit.

To run headlessly from PowerShell or resume an interrupted CSV without re-scoring already-completed `(project_id, image_id)` pairs (while automatically retrying failed rows):

```powershell
# Resume an existing CSV report (or select it in the Report dropdown on the home page)
npm run analyze-projects -- --resume reports/projects-analysis-2026-12-08T11-17-56-47135b69.csv

# Or feed a custom CSV/JSON list of all project IDs exported from your database
npm run analyze-projects -- --input data/all-projects.csv --resume reports/all-projects-audit.csv
```

## Multi-Agent Intelligence (Phase 1)

Pre-extract buyer insight cards offline for Karthik (location), Ananya (floor plans / Vaastu), Sana (legal / NOCs), Sharon (site / master plan), Simran (finance / ATS), and Riya (general). Deterministic site metrics, OpenStreetMap surroundings, and Gemini document / plan inspection become tunable CSV facts. PDF text search and normalized visual boxes produce local proof crops; geo evidence uses a vector radar map rendered through MuPDF.

```powershell
npm run analyze-intel -- --projects 984dada2-3556-5b84-a381-348bc87760a3,3bd51f27-35ef-5a2b-bfec-052d511cedf2,e5795992-e47a-55bf-832a-e1d4c0bf01f9 --max-plans 2 --max-docs 5
```

Set `GEMINI_API_KEY` and optionally `GRUHA_SESSION_COOKIE` locally in `.env`. Set `GEMINI_INTEL_MODEL=gemini-3.5-flash` to choose the JSON model; HTTP 404 switches to `gemini-3.5-flash-lite`. No secrets belong in reports or source control.

| CLI flag | Meaning |
| --- | --- |
| `--projects id1,id2` | Explicit project UUIDs |
| `--limit N` / `--all` | Limit listing / input scope (default 5), or process all |
| `--offset N` | Skip the first N listed / input projects |
| `--tiers gold,silver,copper` | Listing tiers |
| `--domains geo,site,floor_plan,noc_legal` | Domains to extract |
| `--max-plans N` | Floor plans per project (default 3, max 10) |
| `--max-docs N` | Prioritized RERA documents per project (default 8, max 25) |
| `--resume path.csv` | Retain existing facts and skip projects already persisted |
| `--input file.csv` / `file.json` | Custom project list; supports project ID, name, and tier |

Reports are incremental: `reports/agent-intelligence-<timestamp>-<id>.csv`, `reports/agent-intelligence-summary-<timestamp>-<id>.csv`, and `reports/proof-crops/<projectId>/<factId>.png` (JPEG for large photographic crops). Overpass responses are cached under `.cache/overpass/`; three mirrors are tried on failures. The newest polygon floor-plan quality and RERA classification CSVs guide asset selection.

The master CSV has exactly 26 columns:

| Columns | Meaning |
| --- | --- |
| `fact_id` | Stable project / entity / fact-key identifier |
| `project_id`, `project_name`, `tier` | Project identity and listing tier |
| `entity_type`, `entity_id`, `entity_label` | Referenced project, unit, document, or surroundings |
| `agent_id`, `domain`, `fact_key` | Owning specialist, detailed topic, and atomic fact type |
| `question_intents` | Pipe-separated lookup terms for future live-agent retrieval |
| `verdict`, `severity`, `confidence` | GOOD / WATCH / RISK / INFO / MISSING, severity 1–3, confidence 0–1 |
| `structured_json` | Machine-readable measurements, classifications, and source metadata |
| `hud_headline`, `spoken_answer`, `buyer_verify_q` | Short title, buyer-facing answer, and follow-up question |
| `proof_worth_showing` | Whether visual proof was selected |
| `source_type`, `source_doc_id`, `source_page` | Evidence provenance; pages are one-based |
| `crop_bbox_norm` | `ymin,xmin,ymax,xmax` on a 0–1000 scale |
| `proof_excerpt`, `proof_caption`, `proof_image_ref` | Searchable quote, evidence caption, and portable local proof path |

Summary CSVs roll up verdict counts, proof counts, topic flags, and ranked headlines per project. Domain switches select work streams; facts use finer topics such as `geo_hazard`, `vaastu`, `room_usability`, `noc_clearance`, `land_title`, and `finance_ats`.

In the web UI, use **Multi-Agent Intelligence & Visual Proofs (Phase 1 CSV)** to choose scope, domains, an existing report, or explicit IDs. The **Agent intel** tab shows proof images and buyer questions, with specialist / domain / verdict filters, proof-only filtering, pagination, cancellation, and master CSV / summary CSV / JSON downloads.

API: `GET /v1/intel/reports`, `POST /v1/intel/analyze`, `GET` / `DELETE /v1/intel/analyze/:id`, and `GET /v1/intel/proofs/:projectId/:fileName`. Poll with `?since=<result count>` or paginate with `?page=1&pageSize=24`; these modes cannot be combined. Downloads accept `?format=csv`, `summary_csv`, or `json`. Stored proofs remain available before any job starts and without a Gemini key. Failed source checks appear as job warnings and explicit MISSING facts, rather than clean hazard results. Jobs live in memory for 45 minutes after completion; CSVs and proofs survive restart. Resume skips whole projects represented in the CSV, so use a new report to refresh a project or expand its extracted domains.

Geo verdict thresholds are screening heuristics over incomplete OSM data. A missing mapped hazard is not site clearance; confirm geometry, access, approvals, and actual conditions independently. AI findings and crop framing need review before production use. The extractor caps document pages and plans, so a report is not a complete project due-diligence record.

Phase 2: upload proof images to S3 and ingest reviewed facts into a `pdp.project_agent_fact` Postgres table for live specialist retrieval.

## Search flow

1. `GET /v1/floor-plans` loads the selected project's available images. `GET /v1/floor-plans/images/:id` serves each image to the browser.
2. `POST /v1/floor-plans/search` with `{ "query": "clear single-unit floor plans" }` starts a background scan.
3. `GET /v1/floor-plans/search/:id` returns progress and ranked results. Add `?since=0` to fetch only results added after an array index; the browser uses this for efficient polling. `DELETE` on the same URL stops the scan.
4. For each image, the service calls `gemini-decision-1` with one `noul` question about whether that image matches the prompt. Four images are checked concurrently. The UI defaults to showing results with at least 75% match probability; the threshold is adjustable.

The API scores every distinct catalog item in the connected scope. If a candidate cannot be scored, its failure is counted and the UI warns that results may be incomplete. Completed results are kept in memory for 30 minutes and are lost on a server restart. Match probabilities are model estimates; tune the threshold using labeled Gruha examples before using results as an automatic accept/reject rule.

`POST /v1/floor-plans/analyze` remains available for the preliminary quality checks: whether an image is a residential floor plan, whether multiple distinct plans are combined, and a 0–2 readability rubric. Its request accepts either `image.data` as base64 (up to 10 MiB) or `image.url` as HTTPS, plus `image.mimeType` (`image/jpeg`, `image/png`, or `image/webp`).

Run `npm test` for local checks. Live Gemini calls require the API key and real image URLs. This is a local prototype; add authentication and persistent job storage before exposing it as a public service.
