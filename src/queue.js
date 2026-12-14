// Single-worker queue with priority and round-robin interleaving across books.
// One Chrome tab and one human to solve challenges, so jobs run one at a time;
// the queue itself lives in SQLite.
import { config } from './config.js';
import { jobs } from './db.js';
import { runJob, Cancelled, Yielded } from './runner.js';
import { adapterByName } from './sites/index.js';

let current = null; // { id, cancelled, shouldYield }
let wake = null;

// Per-bucket recency counter for round-robin across books at equal priority.
const MAX_TURN_ENTRIES = 1000;
const lastTurn = new Map();
let turnSeq = 0;

// Logical interleaving bucket: book jobs group by (site, bookId) so multiple
// batch jobs for one book alternate with other books; non-book jobs (page, nu)
// are each their own bucket.
export function bookKey(job) {
  if ((job.kind === 'chapters' || job.kind === 'toc') && job.params?.url) {
    try {
      const adapter = adapterByName(job.site);
      const id = adapter?.bookId?.(new URL(job.params.url));
      if (id) return `book:${job.site}:${id}`;
    } catch { /* fall through to per-job key */ }
  }
  return `job:${job.id}`;
}

// Pick the next job from same-priority candidates (already ordered in-progress
// first, then FIFO). Chooses the bucket with the oldest turn (0 = never run),
// preserving candidate order on ties.
export function pickNextJob(candidates, turns = lastTurn) {
  if (!candidates.length) return null;
  let best = null;
  let bestTurn = Infinity;
  const seen = new Set();
  for (const job of candidates) {
    const key = bookKey(job);
    if (seen.has(key)) continue;
    seen.add(key);
    const t = turns.get(key) ?? 0;
    if (t < bestTurn) {
      best = job;
      bestTurn = t;
      if (t === 0) break;
    }
  }
  return best;
}

export function recordTurn(job, turns = lastTurn) {
  const key = bookKey(job);
  turns.delete(key);
  turns.set(key, ++turnSeq);
  if (turns.size > MAX_TURN_ENTRIES) turns.delete(turns.keys().next().value);
}

// True when another queued job at the same priority belongs to a different bucket.
export function hasInterleavePeer(job, samePriorityQueued) {
  const myKey = bookKey(job);
  return samePriorityQueued.some((other) => other.id !== job.id && bookKey(other) !== myKey);
}

export const kick = () => { if (wake) { wake(); wake = null; } };

export function cancel(id) {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.status === 'queued') {
    jobs.finish(id, 'cancelled', { stopReason: 'cancelled' });
  } else if (current && current.id === id) {
    current.cancelled = true; // runner notices at its next check
  }
  return jobs.get(id);
}

export const currentJobId = () => current?.id || null;

export async function startWorker() {
  const n = jobs.requeueStale();
  if (n) console.log(`[queue] requeued ${n} interrupted job(s)`);
  for (;;) {
    const job = pickNextJob(jobs.topQueued());
    if (!job) { await new Promise((r) => { wake = r; setTimeout(r, 5000); }); continue; }
    recordTurn(job);

    const slice = config.interleaveChapters;
    current = {
      id: job.id,
      cancelled: false,
      // Checked by the runner between pages: yield immediately to higher-priority
      // work, or after `interleaveChapters` chapters when a same-priority peer is waiting.
      shouldYield: (turnChapters = 0) => {
        if (jobs.queuedAbove(job.priority)) return 'higher-priority';
        if (slice > 0 && turnChapters >= slice &&
            hasInterleavePeer(job, jobs.queuedAtPriority(job.priority))) {
          return `interleave (${turnChapters} chapters)`;
        }
        return false;
      },
    };
    jobs.start(job.id);
    console.log(`[job ${job.id}] ${job.kind} ${job.site} ${JSON.stringify(job.params)}`);
    try {
      const reason = await runJob(jobs.get(job.id), current);
      jobs.finish(job.id, 'done', { stopReason: reason });
      console.log(`[job ${job.id}] done (${reason})`);
    } catch (err) {
      if (err instanceof Yielded) {
        jobs.setStatus(job.id, 'queued');
        console.log(`[job ${job.id}] yielded (${err.message || 'higher-priority'}); requeued`);
      } else if (err instanceof Cancelled) {
        jobs.finish(job.id, 'cancelled', { stopReason: 'cancelled' });
        console.log(`[job ${job.id}] cancelled`);
      } else {
        jobs.finish(job.id, 'failed', { error: err.message.split('\n')[0] });
        console.error(`[job ${job.id}] failed:`, err);
      }
    } finally {
      current = null;
    }
  }
}
