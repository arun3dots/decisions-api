import { randomUUID } from 'node:crypto';
import { analyzeFloorPlan } from './decisions.js';

const JOB_TTL_MS = 30 * 60 * 1000;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

/** Maps the 0-2 Decisions visual_quality score into a human-readable tier. */
export function visualQualityLabel(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 'Unknown';
  if (score >= 1.5) return 'Clear';
  if (score >= 0.75) return 'Partially readable';
  return 'Unusable';
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** Formats quality audit results as an RFC-4180 CSV document. */
export function formatAnalysisCsv(results) {
  const headers = [
    'id',
    'project',
    'title',
    'source_type',
    'source_file',
    'page_number',
    'is_floor_plan',
    'is_floor_plan_confidence',
    'has_multiple_plans',
    'has_multiple_plans_confidence',
    'visual_quality_score',
    'visual_quality_label',
    'visual_quality_confidence',
    'input_tokens',
  ];
  const lines = [headers.join(',')];
  for (const row of results) {
    lines.push(
      [
        row.id,
        row.project,
        row.title,
        row.sourceType ?? 'image',
        row.sourceFile ?? row.imageUrl ?? '',
        row.pageNumber ?? '',
        row.isFloorPlan,
        row.isFloorPlanConfidence,
        row.hasMultiplePlans,
        row.hasMultiplePlansConfidence,
        row.visualQualityScore,
        row.visualQualityLabel,
        row.visualQualityConfidence,
        row.usage?.total_input_tokens ?? '',
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Manages background batch quality analysis jobs across every item in a catalog
 * using Gemini Decisions (`is_floor_plan`, `has_multiple_plans`, `visual_quality`).
 */
export function createAnalysisManager({
  catalog,
  client,
  concurrency = 4,
  maxItems = Infinity,
  analyze = analyzeFloorPlan,
}) {
  const jobs = new Map();
  const latestByPlan = new Map();

  function prune() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
    }
  }

  function snapshot(job, since) {
    return {
      id: job.id,
      status: job.status,
      scanned: job.scanned,
      failed: job.failed,
      evaluated: job.results.length,
      totalInputTokens: job.totalInputTokens,
      totalOutputTokens: job.totalOutputTokens,
      results: since === undefined ? [...job.results] : job.results.slice(since),
      error: job.error,
      truncated: job.truncated,
    };
  }

  async function run(job, jobMaxItems) {
    let pageToken = null;
    const seen = new Set();
    try {
      do {
        if (job.cancelled) break;
        const page = await catalog.list(pageToken);
        const fresh = page.items.filter((plan) => {
          if (seen.has(plan.id)) return false;
          seen.add(plan.id);
          return true;
        });
        const remaining = jobMaxItems - job.scanned;
        const batch = fresh.slice(0, Math.max(0, remaining));
        let index = 0;

        await Promise.all(
          Array.from({ length: Math.min(concurrency, batch.length) }, async () => {
            while (!job.cancelled && index < batch.length) {
              const plan = batch[index++];
              try {
                let analysis;
                for (let attempt = 0; attempt < 3; attempt++) {
                  try {
                    const image = catalog.getImage ? await catalog.getImage(plan.id) : null;
                    if (catalog.getImage && !image) throw new Error('Floor plan image not found');
                    const inputImage = image
                      ? { data: image.bytes.toString('base64'), mimeType: image.mimeType }
                      : { url: plan.imageUrl, mimeType: plan.mimeType };
                    analysis = await analyze(client, inputImage);
                    break;
                  } catch (error) {
                    const status = Number(error.status ?? error.code);
                    if (attempt === 2 || !RETRYABLE_STATUSES.has(status)) throw error;
                    await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
                  }
                }

                const { answers, usage } = analysis;
                const entry = {
                  ...plan,
                  isFloorPlan: answers.is_floor_plan.noul,
                  isFloorPlanConfidence: answers.is_floor_plan.confidence,
                  hasMultiplePlans: answers.has_multiple_plans.noul,
                  hasMultiplePlansConfidence: answers.has_multiple_plans.confidence,
                  visualQualityScore: answers.visual_quality.score,
                  visualQualityConfidence: answers.visual_quality.confidence,
                  visualQualityProbabilities: answers.visual_quality.probabilities,
                  visualQualityLabel: visualQualityLabel(answers.visual_quality.score),
                  usage: usage ?? null,
                };
                job.totalInputTokens += usage?.total_input_tokens ?? 0;
                job.totalOutputTokens += usage?.total_output_tokens ?? 0;
                job.results.push(entry);
                latestByPlan.set(plan.id, entry);
              } catch (error) {
                job.failed++;
                console.error('Could not analyze floor plan:', plan.id, error);
              } finally {
                job.scanned++;
              }
            }
          }),
        );

        if (fresh.length > remaining || (job.scanned >= jobMaxItems && page.nextPageToken)) {
          job.truncated = true;
          break;
        }
        if (!fresh.length) break;
        pageToken = page.nextPageToken;
      } while (pageToken);

      job.status = job.cancelled ? 'cancelled' : 'completed';
      job.finishedAt ??= Date.now();
    } catch (error) {
      job.status = job.cancelled ? 'cancelled' : 'failed';
      job.error = job.cancelled ? null : error.message;
      job.finishedAt ??= Date.now();
      console.error('Catalog quality analysis failed:', error);
    }
  }

  return {
    start({ maxItems: overrideMaxItems } = {}) {
      prune();
      const effectiveMax = Number.isFinite(overrideMaxItems) && overrideMaxItems > 0 ? overrideMaxItems : maxItems;
      const job = {
        id: randomUUID(),
        status: 'running',
        scanned: 0,
        failed: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        results: [],
        error: null,
        truncated: false,
        cancelled: false,
      };
      jobs.set(job.id, job);
      void run(job, effectiveMax);
      return snapshot(job);
    },
    get(id, since) {
      prune();
      const job = jobs.get(id);
      return job ? snapshot(job, since) : null;
    },
    cancel(id) {
      prune();
      const job = jobs.get(id);
      if (!job) return null;
      job.cancelled = true;
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      return snapshot(job);
    },
    latestResultsMap() {
      return latestByPlan;
    },
  };
}
