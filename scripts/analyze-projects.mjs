import 'dotenv/config';
import path from 'node:path';
import { createDecisionClient } from '../src/decisions.js';
import { createProjectsAnalyzer, loadProjectListFromFile, POLYGON_TIERS, TIERS } from '../src/gruha-projects-analyzer.js';

function parseArgs(argv) {
  const options = {
    resume: null,
    input: null,
    limit: undefined,
    offset: 0,
    concurrency: 4,
    tiers: null,
    cookie: process.env.GRUHA_SESSION_COOKIE,
    onlyWithPolygon: false,
    floorPlansOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--resume' && argv[i + 1]) options.resume = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--input' && argv[i + 1]) options.input = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--limit' && argv[i + 1]) options.limit = Number(argv[++i]);
    else if (arg === '--offset' && argv[i + 1]) options.offset = Number(argv[++i]);
    else if (arg === '--concurrency' && argv[i + 1]) options.concurrency = Number(argv[++i]);
    else if (arg === '--cookie' && argv[i + 1]) options.cookie = argv[++i];
    else if (arg === '--only-polygon') options.onlyWithPolygon = true;
    else if (arg === '--floor-plans-only') options.floorPlansOnly = true;
    else if (arg === '--polygon-floor-plans') {
      options.onlyWithPolygon = true;
      options.floorPlansOnly = true;
    } else if (arg === '--tiers' && argv[i + 1]) {
      options.tiers = argv[++i].split(',').map((t) => t.trim()).filter(Boolean);
    }
  }
  options.tiers ??= options.onlyWithPolygon ? POLYGON_TIERS : TIERS;
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const client = createDecisionClient(process.env.GEMINI_API_KEY);
  const inputProjects = options.input ? await loadProjectListFromFile(options.input) : null;

  const analyzer = createProjectsAnalyzer({
    client,
    concurrency: options.concurrency,
    cookie: options.cookie,
  });

  console.log(`Session cookie: ${options.cookie?.trim() ? 'configured' : 'none (public rate limits apply)'}`);
  if (options.resume) {
    console.log(`Checkpoint/resume enabled: ${options.resume}`);
  }
  if (inputProjects) {
    console.log(`Loaded ${inputProjects.length} projects from ${options.input}`);
  }

  const started = analyzer.start({
    maxProjects: options.limit,
    offset: options.offset,
    tiers: options.tiers,
    resumeCsvPath: options.resume,
    inputProjects,
    onlyWithPolygon: options.onlyWithPolygon,
    floorPlansOnly: options.floorPlansOnly,
  });

  let cancelling = false;
  process.on('SIGINT', () => {
    if (cancelling) process.exit(130);
    cancelling = true;
    console.log('\nStopping cleanly and flushing CSV checkpoint...');
    analyzer.cancel(started.id);
  });

  let snapshot = started;
  while (snapshot.status === 'running') {
    await new Promise((resolve) => setTimeout(resolve, 400));
    snapshot = analyzer.get(started.id);
  }

  if (snapshot.status === 'failed') {
    throw new Error(snapshot.error || 'Projects analysis failed');
  }

  const newlyScored = snapshot.imagesScanned - snapshot.imagesSkippedCached - snapshot.imagesFailed;
  const opsCounts = snapshot.results.reduce((acc, row) => {
    const key = row.opsCategory || 'UNKNOWN';
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});

  const summary = snapshot.projectSummary ?? {};
  console.log('\n=== Gruha Projects Analysis Summary ===');
  console.log(`Status:                  ${snapshot.status}`);
  console.log(`Mode:                    ${options.onlyWithPolygon ? 'has_polygon=true' : 'all'}${options.floorPlansOnly ? ' (floor plans only)' : ''}`);
  console.log(`Projects completed:      ${snapshot.projectsCompleted}/${snapshot.projectsTotal} (${snapshot.projectsFailed} failed)`);
  console.log(`Polygon skipped (false): ${snapshot.projectsSkippedNoPolygon ?? 0}`);
  console.log(`Projects w/ GOOD plans:  ${summary.projectsWithGoodFloorPlans ?? 0}`);
  console.log(`Projects w/ floor plans: ${summary.projectsWithFloorPlans ?? 0}`);
  console.log(`Projects w/ NO plans:    ${summary.projectsWithNoFloorPlans ?? 0}`);
  console.log(`Images discovered:       ${snapshot.imagesDiscovered}`);
  console.log(`Newly scored:            ${newlyScored}`);
  console.log(`Skipped (resumed ok):    ${snapshot.imagesSkippedCached}`);
  console.log(`Failed:                  ${snapshot.imagesFailed}`);
  console.log(`PDFs skipped:            ${snapshot.skippedNonImages}`);
  console.log(`New input tokens:        ${snapshot.totalInputTokens}`);
  console.log(`Ops breakdown:           GOOD_SINGLE=${opsCounts.FLOOR_PLAN_GOOD_SINGLE ?? 0}, BAD_QUALITY=${opsCounts.FLOOR_PLAN_BAD_QUALITY ?? 0}, MULTI_COMBINED=${opsCounts.FLOOR_PLAN_MULTIPLE_COMBINED ?? 0}, NEEDS_REVIEW=${opsCounts.FLOOR_PLAN_NEEDS_REVIEW ?? 0}, NOT_FLOOR_PLAN=${opsCounts.NOT_FLOOR_PLAN ?? 0}`);
  console.log(`CSV checkpoint file:     ${snapshot.csvPath}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
