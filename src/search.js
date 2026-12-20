import { randomUUID } from 'node:crypto';
import { matchFloorPlan } from './decisions.js';

const JOB_TTL_MS = 30 * 60 * 1000;

export function createSearchManager({ catalog, client, concurrency = 4, maxItems = Infinity, match = matchFloorPlan }) {
  const jobs = new Map();

  function prune() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
    }
  }

  function snapshot(job, since) {
    return {
      id: job.id,
      query: job.query,
      status: job.status,
      scanned: job.scanned,
      failed: job.failed,
      evaluated: job.results.length,
      results: since === undefined
        ? [...job.results].sort((a, b) => b.probability - a.probability)
        : job.results.slice(since),
      error: job.error,
      truncated: job.truncated,
    };
  }

  async function run(job) {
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
        const remaining = maxItems - job.scanned;
        const batch = fresh.slice(0, remaining);
        let index = 0;
        await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, async () => {
          while (!job.cancelled && index < batch.length) {
            const plan = batch[index++];
            try {
              let answer;
              for (let attempt = 0; attempt < 3; attempt++) {
                try {
                  const image = catalog.getImage ? await catalog.getImage(plan.id) : null;
                  if (catalog.getImage && !image) throw new Error('Floor plan image not found');
                  answer = await match(client, plan, job.query, image);
                  break;
                } catch (error) {
                  const status = Number(error.status ?? error.code);
                  if (attempt === 2 || ![429, 500, 502, 503, 504].includes(status)) throw error;
                  await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
                }
              }
              job.results.push({ ...plan, probability: answer.probability, confidence: answer.confidence });
            } catch (error) {
              job.failed++;
              console.error('Could not score floor plan:', plan.id, error);
            } finally {
              job.scanned++;
            }
          }
        }));
        if (fresh.length > remaining || (job.scanned >= maxItems && page.nextPageToken)) {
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
      console.error('Floor plan search failed:', error);
    }
  }

  return {
    start(query) {
      prune();
      const job = { id: randomUUID(), query, status: 'running', scanned: 0, failed: 0, results: [], error: null, truncated: false, cancelled: false };
      jobs.set(job.id, job);
      void run(job);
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
  };
}
