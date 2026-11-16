// Background job monitor for the EIMS Auto Job Relay.
//
// Scans persisted job records on a bounded interval, detects completion from the
// runner's exit metadata, and hands finalization to the control plane. The
// monitor is read-only with respect to the agent: it never starts, retries or
// writes agent work.
//
// Adoption rules (see docs/AUTO_JOB_RELAY.md):
//   exit.json present and identity-matching  -> finalize (idempotent)
//   no exit.json, fresh heartbeat            -> still running
//   no exit.json, stale heartbeat            -> interrupt (liveness is proven
//                                               by the control plane before any
//                                               lock is released)
//
// A job already interrupted because its runner vanished is revisited: if the
// real exit document shows up later, the interruption is reconciled to the
// actual outcome instead of leaving a permanent wrong verdict.
//
// Finalization and interruption acquire the per-job finalize lock themselves, so
// two server instances cannot both finalize the same job.

import { ACTIVE_STATUSES } from './job-store.mjs';

export function createMonitor({
  store,
  projects,
  audit,
  onFinalize,
  onInterrupt,
  onReconcile,
  intervalMs = 1000,
  staleMs = 30000,
  queuedGraceMs = 60000,
  reconcileWindowMs = 5 * 60 * 1000,
  log = () => {}
}) {
  const inFlight = new Set();
  let timer = null;
  let ticking = false;
  let ticks = 0;
  let finalized = 0;
  let interrupted = 0;

  const projectIds = () => [...projects.keys()];

  function isRevisitable(job) {
    if (job.status !== 'interrupted') return false;
    if (job.error !== 'RUNNER_LOST' && job.error !== 'RUNNER_NEVER_STARTED') return false;
    // Bounded window: after this the record is final. Revisiting forever would
    // keep reading files, and any pid recorded on it is far more likely to have
    // been recycled by then.
    const finishedMs = new Date(job.finishedAt || 0).getTime();
    if (!Number.isFinite(finishedMs) || finishedMs === 0) return false;
    return Date.now() - finishedMs <= reconcileWindowMs;
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    ticks += 1;
    try {
      const records = store.list(projectIds());
      for (const job of records) {
        // Command jobs (run_tests/run_command) keep their own in-process
        // lifecycle and their passed/failed vocabulary. Only agent jobs are
        // runner-owned and therefore supervised here.
        if (job.kind !== 'agent') continue;
        if (!ACTIVE_STATUSES.has(job.status) && !isRevisitable(job)) continue;
        if (inFlight.has(job.jobId)) continue;
        inFlight.add(job.jobId);
        try {
          await inspect(job);
        } catch (error) {
          log(`monitor: ${job.jobId}: ${error && error.message}`);
        } finally {
          inFlight.delete(job.jobId);
        }
      }
    } finally {
      ticking = false;
    }
  }

  async function inspect(job) {
    const projectId = job.projectId;

    if (isRevisitable(job)) {
      // Reconcile only: this path never kills anything. It accepts a late exit
      // document only if the run token still matches this job.
      await onReconcile(job);
      return;
    }

    if (job.status === 'queued') {
      const started = new Date(job.startedAt || job.createdAt || 0).getTime();
      if (Date.now() - started > queuedGraceMs) {
        const marked = await onInterrupt(job, 'RUNNER_NEVER_STARTED');
        if (marked) interrupted += 1;
      }
      return;
    }

    const exit = store.readExit(job.jobId, projectId);
    if (exit) {
      const result = await onFinalize(job, exit);
      if (result) {
        finalized += 1;
        return;
      }
      // An exit document that did not verify (or a finalize that lost the lock)
      // must not pin the job forever. Fall through to the liveness rules; the
      // interrupt path is what reconciles a genuine late exit.
    }

    // A job that was just created has no heartbeat yet. Only consider it lost
    // once it has also existed longer than the stale window, so startup and
    // spawn latency can never be mistaken for a dead runner.
    const ageMs = store.heartbeatAgeMs(job.jobId, projectId);
    const startedAgeMs = Date.now() - new Date(job.startedAt || job.createdAt || 0).getTime();
    if (ageMs > staleMs && startedAgeMs > staleMs) {
      const marked = await onInterrupt(job, 'RUNNER_LOST');
      if (marked) interrupted += 1;
    }
  }

  return {
    start() {
      if (timer) return this;
      timer = setInterval(() => { tick().catch((error) => log(`monitor tick failed: ${error && error.message}`)); }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      tick().catch(() => {});
      log(`monitor started intervalMs=${intervalMs} staleMs=${staleMs} projects=${projectIds().join(',')}`);
      return this;
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      return this;
    },
    async tickNow() { await tick(); return this; },
    stats() {
      return { ticks, finalized, interrupted, inFlight: inFlight.size, running: Boolean(timer) };
    }
  };
}
