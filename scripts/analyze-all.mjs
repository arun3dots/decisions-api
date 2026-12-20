import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createAnalysisManager, formatAnalysisCsv } from '../src/analysis.js';
import { createDecisionClient } from '../src/decisions.js';
import { createLocalCatalog } from '../src/local-catalog.js';

function parseArgs(argv) {
  const options = {
    dirs: null,
    limit: Infinity,
    out: path.resolve(process.cwd(), 'reports', 'analysis'),
    threshold: 0.5,
    concurrency: 4,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dirs' && argv[i + 1]) options.dirs = argv[++i];
    else if (arg === '--limit' && argv[i + 1]) options.limit = Number(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) options.out = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--threshold' && argv[i + 1]) options.threshold = Number(argv[++i]);
    else if (arg === '--concurrency' && argv[i + 1]) options.concurrency = Number(argv[++i]);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const catalog = createLocalCatalog(options.dirs ? { dirs: options.dirs } : {});
  if (!catalog.configured) {
    throw new Error('No local directories configured. Set LOCAL_PLANS_DIRS or pass --dirs "D:\\plan;..."');
  }
  const client = createDecisionClient(process.env.GEMINI_API_KEY);
  const manager = createAnalysisManager({ catalog, client, concurrency: options.concurrency });

  console.log(`Starting quality audit across ${catalog.scope}...`);
  const started = manager.start({ maxItems: options.limit });

  let snapshot = started;
  let lastLogged = 0;
  while (snapshot.status === 'running') {
    await new Promise((resolve) => setTimeout(resolve, 600));
    snapshot = manager.get(started.id);
    if (snapshot.scanned > lastLogged) {
      lastLogged = snapshot.scanned;
      console.log(`  Checked ${snapshot.scanned} items (${snapshot.failed} failed)...`);
    }
  }

  if (snapshot.status === 'failed') {
    throw new Error(snapshot.error || 'Analysis job failed');
  }

  const outBase = options.out.replace(/\.(json|csv)$/i, '');
  await mkdir(path.dirname(outBase), { recursive: true });
  const jsonPath = `${outBase}.json`;
  const csvPath = `${outBase}.csv`;

  await writeFile(jsonPath, JSON.stringify(snapshot, null, 2), 'utf8');
  await writeFile(csvPath, formatAnalysisCsv(snapshot.results), 'utf8');

  const floorPlans = snapshot.results.filter((r) => r.isFloorPlan >= options.threshold);
  const filteredOut = snapshot.results.filter((r) => r.isFloorPlan < options.threshold);
  const multiPlans = floorPlans.filter((r) => r.hasMultiplePlans >= 0.5);
  const clear = floorPlans.filter((r) => r.visualQualityScore >= 1.5);
  const partial = floorPlans.filter((r) => r.visualQualityScore >= 0.75 && r.visualQualityScore < 1.5);
  const unusable = floorPlans.filter((r) => r.visualQualityScore < 0.75);

  console.log('\n=== Gemini Decisions Quality Audit Summary ===');
  console.log(`Total scanned:         ${snapshot.scanned}`);
  console.log(`Floor plans (>= ${options.threshold}):  ${floorPlans.length}`);
  console.log(`Filtered out (< ${options.threshold}): ${filteredOut.length}`);
  console.log(`Combined multi-plans:  ${multiPlans.length}`);
  console.log(`Quality (floor plans): Clear=${clear.length}, Partial=${partial.length}, Unusable=${unusable.length}`);
  console.log(`Failed to score:       ${snapshot.failed}`);
  console.log(`Total input tokens:    ${snapshot.totalInputTokens}`);
  console.log(`JSON report:           ${jsonPath}`);
  console.log(`CSV report:            ${csvPath}`);

  if (filteredOut.length) {
    console.log('\nFiltered out items (is_floor_plan = false):');
    for (const item of filteredOut.slice(0, 15)) {
      console.log(`  - [${(item.isFloorPlan * 100).toFixed(0)}%] ${item.project} / ${item.title}`);
    }
    if (filteredOut.length > 15) {
      console.log(`  ... and ${filteredOut.length - 15} more (see CSV/JSON report)`);
    }
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
