import 'dotenv/config';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { POLYGON_TIERS } from '../src/gruha-projects-analyzer.js';
import {
  createProjectIntelAnalyzer,
  DEFAULT_INTEL_MODEL,
  INTEL_DOMAINS,
} from '../src/project-intel-analyzer.js';

function parseArgs(argv) {
  const options = {
    resume: null,
    input: null,
    projects: null,
    limit: 5,
    offset: 0,
    maxPlans: 3,
    maxDocs: 8,
    tiers: POLYGON_TIERS,
    domains: INTEL_DOMAINS,
    cookie: process.env.GRUHA_SESSION_COOKIE,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--resume' && argv[i + 1]) options.resume = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--input' && argv[i + 1]) options.input = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--projects' && argv[i + 1]) {
      options.projects = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--limit' && argv[i + 1]) options.limit = Number(argv[++i]);
    else if (arg === '--all') options.limit = null;
    else if (arg === '--offset' && argv[i + 1]) options.offset = Number(argv[++i]);
    else if (arg === '--max-plans' && argv[i + 1]) options.maxPlans = Number(argv[++i]);
    else if (arg === '--max-docs' && argv[i + 1]) options.maxDocs = Number(argv[++i]);
    else if (arg === '--cookie' && argv[i + 1]) options.cookie = argv[++i];
    else if (arg === '--tiers' && argv[i + 1]) {
      options.tiers = argv[++i]
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg === '--domains' && argv[i + 1]) {
      const requested = argv[++i]
        .split(',')
        .map((d) => d.trim().toLowerCase())
        .map((d) => {
          if (d === 'vaastu' || d === 'floorplan' || d === 'plans') return 'floor_plan';
          if (d === 'noc' || d === 'legal' || d === 'rera') return 'noc_legal';
          return d;
        })
        .filter((d) => INTEL_DOMAINS.includes(d));
      if (requested.length === 0) {
        throw new Error(`Invalid --domains. Expected subset of: ${INTEL_DOMAINS.join(', ')}`);
      }
      options.domains = [...new Set(requested)];
    } else throw new Error(`Unknown flag or missing value: ${arg}`);
  }
  for (const [key, min, max] of [['limit', 1, Number.MAX_SAFE_INTEGER], ['offset', 0, Number.MAX_SAFE_INTEGER], ['maxPlans', 0, 10], ['maxDocs', 0, 25]]) {
    if (options[key] !== null && (!Number.isSafeInteger(options[key]) || options[key] < min || options[key] > max)) throw new Error(`Invalid --${key}: expected an integer between ${min} and ${max}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const needsGemini = options.domains.some((d) => d === 'floor_plan' || d === 'noc_legal' || d === 'site');
  const client =
    needsGemini && process.env.GEMINI_API_KEY
      ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
      : null;

  if (needsGemini && !client && !(options.domains.length === 1 && options.domains[0] === 'geo')) {
    throw new Error('GEMINI_API_KEY is required in .env for vision/document domains');
  }

  const analyzer = createProjectIntelAnalyzer({
    client,
    cookie: options.cookie,
  });

  console.log('=== Phase 1 Multi-Agent Pre-Extracted Intelligence & Proof Cropper ===');
  console.log(`Gemini model:   ${DEFAULT_INTEL_MODEL}`);
  console.log(`Domains:        ${options.domains.join(', ')}`);
  console.log(`Session cookie: ${options.cookie?.trim() ? 'configured' : 'none (public rate limits apply)'}`);
  if (options.projects) {
    console.log(`Target IDs:     ${options.projects.join(', ')}`);
  } else {
    console.log(`Tiers:          ${options.tiers.join(', ')} (limit=${options.limit ?? 'all'}, offset=${options.offset})`);
  }
  if (options.resume) {
    console.log(`Resuming CSV:   ${options.resume}`);
  }

  const started = analyzer.start({
    tiers: options.tiers,
    domains: options.domains,
    maxProjects: options.limit,
    offset: options.offset,
    maxPlansPerProject: options.maxPlans,
    maxDocsPerProject: options.maxDocs,
    resumeCsv: options.resume,
    projectIds: options.projects,
    projectsFile: options.input,
  });

  await analyzer.waitFor(started.id);
  const finalJob = analyzer.get(started.id);

  if (finalJob.status !== 'completed') {
    throw new Error(`Extraction job ended with status="${finalJob.status}": ${finalJob.error || 'unknown error'}`);
  }

  const s = finalJob.stats;
  console.log('\n=== Multi-Agent Intelligence Extraction Summary ===');
  console.log(`Master CSV:        reports/${finalJob.csvPath}`);
  console.log(`Project Rollup:    reports/${finalJob.summaryCsvPath}`);
  console.log(`Projects scanned:  ${finalJob.projectsCompleted} (resumed: ${finalJob.projectsResumed})`);
  console.log(`Total insights:    ${s.totalFacts}`);
  console.log(`  RISK:            ${s.riskCount}`);
  console.log(`  WATCH:           ${s.watchCount}`);
  console.log(`  GOOD:            ${s.goodCount}`);
  console.log(`  INFO / MISSING:  ${s.infoCount + s.missingCount}`);
  console.log(`Proof PNG crops:   ${s.proofCropsCount}`);
  console.log(`Input tokens:      ${finalJob.totalInputTokens.toLocaleString()}`);
  console.log(`Output tokens:     ${finalJob.totalOutputTokens.toLocaleString()}`);
  console.log(`By Specialist:     ${JSON.stringify(s.byAgent)}`);
  console.log(`By Domain:         ${JSON.stringify(s.byDomain)}`);
  if (finalJob.warnings?.length) console.log(`Incomplete checks: ${finalJob.warnings.length} (see extraction warnings above)`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
