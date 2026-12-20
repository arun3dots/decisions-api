import 'dotenv/config';
import path from 'node:path';
import { createDecisionClient } from '../src/decisions.js';
import { loadProjectListFromFile, POLYGON_TIERS } from '../src/gruha-projects-analyzer.js';
import {
  createReraAnalyzer,
  reformatReraCsvFile,
  RERA_CATEGORY_GROUPS,
  RERA_CLASSIFICATION_MODES,
} from '../src/gruha-rera-analyzer.js';

function parseArgs(argv) {
  const options = {
    resume: null,
    reformat: null,
    input: null,
    limit: undefined,
    offset: 0,
    concurrency: 4,
    tiers: POLYGON_TIERS,
    cookie: process.env.GRUHA_SESSION_COOKIE,
    onlyWithPolygon: false,
    classificationMode: 'ai_all',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--resume' && argv[i + 1]) options.resume = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--reformat' && argv[i + 1]) options.reformat = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--input' && argv[i + 1]) options.input = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--limit' && argv[i + 1]) options.limit = Number(argv[++i]);
    else if (arg === '--offset' && argv[i + 1]) options.offset = Number(argv[++i]);
    else if (arg === '--concurrency' && argv[i + 1]) options.concurrency = Number(argv[++i]);
    else if (arg === '--cookie' && argv[i + 1]) options.cookie = argv[++i];
    else if (arg === '--only-polygon') options.onlyWithPolygon = true;
    else if (arg === '--hybrid') options.classificationMode = 'hybrid';
    else if (arg === '--no-ai') options.classificationMode = 'rules_only';
    else if (arg === '--mode' && argv[i + 1]) {
      const val = argv[++i].trim();
      if (!RERA_CLASSIFICATION_MODES.includes(val)) {
        throw new Error(`Invalid --mode "${val}". Expected one of: ${RERA_CLASSIFICATION_MODES.join(', ')}`);
      }
      options.classificationMode = val;
    } else if (arg === '--tiers' && argv[i + 1]) {
      options.tiers = argv[++i].split(',').map((t) => t.trim()).filter(Boolean);
    }
  }
  return options;
}

function printBreakdown(summary) {
  const groupCounts = summary.groupCounts ?? {};
  const projectsByGroup = summary.projectsByGroup ?? {};
  const typeCounts = summary.typeCounts ?? {};
  const projectsByType = summary.projectsByType ?? {};

  console.log('\nCategory Groups:');
  for (const group of RERA_CATEGORY_GROUPS) {
    const fileCount = groupCounts[group] ?? 0;
    const projectCount = projectsByGroup[group] ?? 0;
    if (fileCount > 0) {
      console.log(`  ${group.padEnd(30)} ${String(fileCount).padStart(6)} files across ${projectCount} projects`);
    }
  }

  const sortedTypes = Object.entries(typeCounts).sort((a, b) => b[1] - a[1]);
  if (sortedTypes.length > 0) {
    console.log('\nDocument Types:');
    for (const [docType, fileCount] of sortedTypes) {
      if (fileCount > 0) {
        console.log(`  ${docType.padEnd(48)} ${String(fileCount).padStart(6)} files (${projectsByType[docType] ?? 0} projects)`);
      }
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.reformat) {
    const result = await reformatReraCsvFile(options.reformat);
    console.log('\n=== Re-formatted Existing RERA CSV for Ops ===');
    console.log(`CSV file:                ${result.csvPath}`);
    console.log(`Total CSV rows kept:     ${result.totalCsvRows}`);
    console.log(`Categorized RERA files:  ${result.totalFiles}`);
    printBreakdown(result.summary);
    return;
  }

  const needsAi = options.classificationMode !== 'rules_only';
  const client = needsAi && process.env.GEMINI_API_KEY
    ? createDecisionClient(process.env.GEMINI_API_KEY)
    : null;
  if (needsAi && !client) {
    throw new Error('GEMINI_API_KEY is required unless --no-ai / --mode rules_only is specified');
  }
  const inputProjects = options.input ? await loadProjectListFromFile(options.input) : null;

  const analyzer = createReraAnalyzer({
    client,
    concurrency: options.concurrency,
    cookie: options.cookie,
  });

  console.log(`Session cookie: ${options.cookie?.trim() ? 'configured' : 'none (public rate limits apply)'}`);
  console.log(`Mode:           ${options.classificationMode}`);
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
    onlyWithPolygon: options.onlyWithPolygon,
    classificationMode: options.classificationMode,
    inputProjects,
  });

  let cancelling = false;
  process.on('SIGINT', () => {
    if (cancelling) process.exit(130);
    cancelling = true;
    console.log('\nStopping cleanly and flushing RERA CSV checkpoint...');
    analyzer.cancel(started.id);
  });

  let snapshot = started;
  while (snapshot.status === 'running') {
    await new Promise((resolve) => setTimeout(resolve, 400));
    snapshot = analyzer.get(started.id);
  }

  if (snapshot.status === 'failed') {
    throw new Error(snapshot.error || 'RERA files analysis failed');
  }

  const summary = snapshot.categorySummary ?? {};

  console.log('\n=== Gruha RERA Files Categorization Summary ===');
  console.log(`Status:                  ${snapshot.status}`);
  console.log(`Projects completed:      ${snapshot.projectsCompleted}/${snapshot.projectsTotal} (${snapshot.projectsFailed} failed)`);
  console.log(`Projects w/ RERA files:  ${summary.projectsWithReraFiles ?? 0}`);
  console.log(`Projects w/ NO RERA:     ${summary.projectsWithNoReraFiles ?? 0}`);
  console.log(`Polygon skipped (false): ${snapshot.projectsSkippedNoPolygon ?? 0}`);
  console.log(`RERA files discovered:   ${snapshot.filesDiscovered}`);
  console.log(`Processed (rule / AI):   ${snapshot.filesProcessed} (${snapshot.filesClassifiedByRule} rules, ${snapshot.filesClassifiedByAi} AI, ${snapshot.filesSkippedCached} resumed, ${snapshot.filesFailed} failed)`);
  console.log(`AI input tokens:         ${snapshot.totalInputTokens}`);
  printBreakdown(summary);
  console.log(`\nCSV checkpoint file:     ${snapshot.csvPath}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
