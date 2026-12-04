// Agent Monitor lifecycle manager (Trigger C).
//
// Launch one visible EIMS Agent Monitor TUI when a Claude Code/OpenCode job
// becomes running; keep it open while relevant jobs are active; close it after
// an idle grace period or on gateway shutdown.
//
// Ownership is a lease file held with FileShare.None by the monitor wrapper. A
// live lease proves the recorded PID is still our monitor, so a recycled PID is
// never killed. A per-state-directory gateway lock makes a second gateway
// passive instead of fighting over the monitor.
//
// Everything is injected (adapter, scheduler, clock, store) for deterministic
// race tests.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ACTIVE_STATUSES } from './job-store.mjs';

const DEFAULT_AGENTS = ['claude_code', 'opencode'];

function safeSession(value) {
  return String(value || 'default').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function atomicWrite(file, value) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createAgentMonitorManager({
  sessionId,
  processId = process.pid,
  stateDir,
  scriptPath,
  launcherPath,
  artifactRoot,
  agents = DEFAULT_AGENTS,
  idleGraceMs = 5000,
  pollSeconds = 2,
  maxRelaunchAttempts = 3,
  watchdogMs = 5000,
  shutdownWaitMs = 3000,
  enabled = true,
  disabledReason = null,
  adapter,
  scheduler,
  clock = { now: () => Date.now() },
  store,
  projectIds = () => [],
  isPidAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  },
  audit = () => {},
  log = () => {}
}) {
  const agentSet = new Set(agents);
  const dir = path.join(stateDir, 'monitor');
  const lockFile = path.join(dir, 'lock.json');
  const leaseFile = path.join(dir, 'monitor.lease');
  const gatewayLockFile = path.join(dir, 'gateway.lock');
  const launchMutexFile = path.join(dir, 'launch.mutex');
  const schedulerImpl = scheduler || {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id)
  };

  const active = new Map();
  let owned = null;
  let idleTimer = null;
  let watchdogTimer = null;
  let launching = null;
  let shuttingDown = false;
  let passive = false;
  // Retry budget is cumulative for one active-job lifecycle. Elapsed time never
  // prunes it; only `beginLifecycle` (a new job after the previous lifecycle has
  // fully closed) resets it.
  let lifecycleOpen = false;
  let spawnAttempts = 0;
  let relaunchSuspended = false;
  let gatewayLockOwned = false;
  const stats = { launches: 0, adopted: 0, idleCloses: 0, relaunches: 0, launchFailures: 0, orphanAdoptions: 0 };

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  function relevant(job) {
    return job && job.kind === 'agent' && agentSet.has(job.agentId);
  }

  function syncActive() {
    if (!store) return;
    const jobs = store.list(projectIds()) || [];
    active.clear();
    for (const job of jobs) {
      if (relevant(job) && ACTIVE_STATUSES.has(job.status)) active.set(job.jobId, job);
    }
  }

  function clearIdle() {
    if (idleTimer !== null) {
      schedulerImpl.clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  // A lifecycle starts with the first relevant job and stays open through the
  // idle grace period after the last job ends. A job that joins an open
  // lifecycle continues the same budget; it must not refill it.
  function beginLifecycle() {
    lifecycleOpen = true;
    spawnAttempts = 0;
    relaunchSuspended = false;
  }

  function endLifecycle() {
    lifecycleOpen = false;
  }

  function cleanupLaunchStates() {
    try {
      const now = Date.now();
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('launch-') || !name.endsWith('.json')) continue;
        const file = path.join(dir, name);
        try {
          if (now - fs.statSync(file).mtimeMs > 60 * 60 * 1000) fs.rmSync(file, { force: true });
        } catch { /* noop */ }
      }
    } catch { /* noop */ }
  }

  // ------------------------------------------------------------------
  // ownership
  // ------------------------------------------------------------------

  function acquireGatewayLock() {
    if (gatewayLockOwned) return true;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.writeFileSync(gatewayLockFile, JSON.stringify({ sessionId: safeSession(sessionId), pid: processId }), {
          encoding: 'utf8', mode: 0o600, flag: 'wx'
        });
        gatewayLockOwned = true;
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const lock = readJson(gatewayLockFile);
        if (lock && Number.isInteger(lock.pid) && lock.pid !== processId) {
          if (isPidAlive(lock.pid)) {
            passive = true;
            audit({ event: 'monitor.multi_gateway_detected', otherSession: lock.sessionId, result: 'passive' });
            return false;
          }
        }
        try { fs.rmSync(gatewayLockFile, { force: true }); } catch { /* noop */ }
      }
    }
    passive = true;
    return false;
  }

  function releaseGatewayLock() {
    if (!gatewayLockOwned) return;
    try { fs.rmSync(gatewayLockFile, { force: true }); } catch { /* noop */ }
    gatewayLockOwned = false;
  }

  function leaseHeld() {
    try {
      return Boolean(adapter.isLeaseHeld(leaseFile));
    } catch {
      return false;
    }
  }

  function validLock(lock) {
    return Boolean(
      lock
      && lock.leaseFile === leaseFile
      && Number.isInteger(lock.pid)
      && lock.pid > 0
      && leaseHeld()
    );
  }

  function adoptExisting() {
    const lock = readJson(lockFile);
    if (lock && lock.status === 'launching' && lock.sessionId === safeSession(sessionId)) {
      // This gateway's own launch is in flight; never reap its provisional lock.
      return false;
    }
    if (validLock(lock)) {
      owned = { ...lock };
      stats.adopted += 1;
      audit({ event: 'monitor.adopted', monitorPid: lock.pid, sessionId: lock.sessionId });
      return true;
    }
    // Orphan: a lease is held but no usable lock (gateway died mid-launch).
    if (leaseHeld()) {
      let files = [];
      try {
        const preferred = lock && lock.nonce ? `launch-${lock.nonce}.json` : null;
        const names = fs.readdirSync(dir).filter((name) => name.startsWith('launch-') && name.endsWith('.json'));
        files = names.map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        if (preferred) {
          const index = files.findIndex((entry) => entry.name === preferred);
          if (index > 0) files.unshift(files.splice(index, 1)[0]);
        }
      } catch { /* noop */ }
      for (const file of files) {
        const state = readJson(path.join(dir, file.name));
        if (!state || !Number.isInteger(state.pid) || state.pid <= 0) continue;
        if (!isPidAlive(state.pid)) continue;
        const record = {
            sessionId: safeSession(sessionId),
            pid: state.pid,
            startTime: state.startedAt || null,
            nonce: state.nonce || null,
            leaseFile,
            launchedAt: state.launchedAt || new Date(clock.now()).toISOString(),
            reason: 'orphan_adopted',
            scriptPath,
            artifactRoot
          };
          atomicWrite(lockFile, record);
          owned = record;
          stats.adopted += 1;
          stats.orphanAdoptions += 1;
          audit({ event: 'monitor.orphan_adopted', monitorPid: state.pid });
          return true;
      }
    }
    if (lock) {
      try { fs.rmSync(lockFile, { force: true }); } catch { /* noop */ }
      audit({ event: 'monitor.stale_lock_removed', monitorPid: lock.pid });
    }
    if (!leaseHeld() && fs.existsSync(leaseFile)) {
      try { fs.rmSync(leaseFile, { force: true }); } catch { /* noop */ }
    }
    return false;
  }

  function ownedAlive() {
    return Boolean(owned && owned.leaseFile === leaseFile && leaseHeld());
  }

  function removeLock() {
    try { fs.rmSync(lockFile, { force: true }); } catch { /* noop */ }
  }

  async function closeOwned(reason, { sync = false } = {}) {
    if (!owned) return false;
    const record = owned;
    if (!ownedAlive()) {
      owned = null;
      removeLock();
      audit({ event: 'monitor.close_skipped', monitorPid: record.pid, reason: 'lease_not_held' });
      return true;
    }
    try {
      if (sync) adapter.closeSync(record.pid, { graceful: true });
      else await adapter.close(record.pid, { graceful: true });
      owned = null;
      removeLock();
      audit({ event: 'monitor.closed', monitorPid: record.pid, reason, result: 'closed' });
      return true;
    } catch (error) {
      audit({ event: 'monitor.close_failed', monitorPid: record.pid, reason, error: String(error.message || error).slice(0, 200) });
      return false;
    }
  }

  // ------------------------------------------------------------------
  // launch
  // ------------------------------------------------------------------

  async function withLaunchMutex(fn) {
    let acquired = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        fs.writeFileSync(launchMutexFile, String(processId), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        acquired = true;
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await delay(100);
      }
    }
    if (!acquired) {
      // A stuck launch mutex must not permanently block monitoring.
      try { fs.rmSync(launchMutexFile, { force: true }); } catch { /* noop */ }
      try {
        fs.writeFileSync(launchMutexFile, String(processId), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        acquired = true;
      } catch { /* fall through */ }
    }
    if (!acquired) throw new Error('MONITOR_LAUNCH_MUTEX_BUSY');
    try {
      return await fn();
    } finally {
      try { fs.rmSync(launchMutexFile, { force: true }); } catch { /* noop */ }
    }
  }

  async function launch(reason) {
    const nonce = randomUUID();
    const stateFile = path.join(dir, `launch-${nonce}.json`);
    // Provisional lock: if this gateway dies during launch, the next start can
    // adopt the orphan from the lease + state file instead of blocking forever.
    atomicWrite(lockFile, {
      sessionId: safeSession(sessionId),
      status: 'launching',
      nonce,
      leaseFile,
      pid: null,
      startTime: null,
      launchedAt: new Date(clock.now()).toISOString(),
      reason,
      scriptPath,
      artifactRoot
    });

    let result;
    try {
      result = await adapter.spawnVisible({
        scriptPath, launcherPath, artifactRoot, pollSeconds, nonce, stateFile, leaseFile
      });
      if (!result || !Number.isInteger(result.pid) || result.pid <= 0) {
        throw new Error('MONITOR_PID_UNAVAILABLE');
      }
      if (shuttingDown) {
        // Shutdown raced the launch: close the wrapper we just learned about.
        try { adapter.closeSync(result.pid, { graceful: false }); } catch { /* noop */ }
        removeLock();
        for (const file of [stateFile, leaseFile]) {
          try { fs.rmSync(file, { force: true }); } catch { /* noop */ }
        }
        throw new Error('SHUTTING_DOWN');
      }
    } catch (error) {
      removeLock();
      try { fs.rmSync(stateFile, { force: true }); } catch { /* noop */ }
      throw error;
    }

    const record = {
      sessionId: safeSession(sessionId),
      pid: result.pid,
      startTime: result.startTime || null,
      nonce,
      leaseFile,
      launchedAt: new Date(clock.now()).toISOString(),
      reason,
      scriptPath,
      artifactRoot
    };
    atomicWrite(lockFile, record);
    owned = record;
    stats.launches += 1;
    audit({ event: 'monitor.launched', monitorPid: record.pid, reason, sessionId: record.sessionId });
    return record;
  }

  async function ensure(reason) {
    if (!enabled || passive || shuttingDown) return null;
    if (ownedAlive()) return owned;
    if (launching) return launching;
    if (adoptExisting()) return owned;
    if (relaunchSuspended) return null;
    launching = (async () => {
      try {
        return await withLaunchMutex(async () => {
          if (ownedAlive()) return owned;
          if (adoptExisting()) return owned;
          if (relaunchSuspended) return null;
          // Cumulative budget for this lifecycle: the first spawn is the
          // initial launch, every later spawn is a relaunch. Slow or failed
          // attempts still consume budget, so elapsed time cannot evade it.
          if (spawnAttempts >= maxRelaunchAttempts + 1) {
            relaunchSuspended = true;
            audit({
              event: 'monitor.relaunch_aborted',
              attempts: Math.max(0, spawnAttempts - 1),
              reason: 'bounded_restart_loop'
            });
            return null;
          }
          const isRelaunch = spawnAttempts > 0;
          spawnAttempts += 1;
          if (isRelaunch) {
            stats.relaunches += 1;
            audit({ event: 'monitor.relaunch', attempt: spawnAttempts - 1 });
          }
          return await launch(reason);
        });
      } catch (error) {
        stats.launchFailures += 1;
        audit({ event: 'monitor.launch_failed', reason, error: String(error.message || error).slice(0, 300) });
        return null;
      } finally {
        launching = null;
      }
    })();
    return launching;
  }

  // ------------------------------------------------------------------
  // idle + watchdog
  // ------------------------------------------------------------------

  function scheduleIdleClose() {
    clearIdle();
    audit({ event: 'monitor.idle_scheduled', graceMs: idleGraceMs, active: active.size });
    idleTimer = schedulerImpl.setTimeout(async () => {
      idleTimer = null;
      if (shuttingDown) return;
      syncActive();
      audit({ event: 'monitor.idle_check', active: active.size });
      if (active.size > 0) return;
      const hadMonitor = Boolean(owned);
      if (hadMonitor) {
        if (!(await closeOwned('idle'))) return;
      }
      if (active.size > 0) return; // a new job raced the close
      if (hadMonitor) {
        stats.idleCloses += 1;
        audit({ event: 'monitor.idle_closed', reason: 'no_active_jobs' });
      }
      endLifecycle();
    }, Math.max(0, idleGraceMs));
  }

  function watchdog() {
    if (!enabled || passive || shuttingDown) return;
    syncActive();
    if (active.size > 0 && !lifecycleOpen) beginLifecycle();
    if (active.size === 0) {
      if (idleTimer === null && (ownedAlive() || lifecycleOpen)) scheduleIdleClose();
      return;
    }
    if (ownedAlive()) return;
    if (launching) return;
    if (owned) {
      owned = null;
      removeLock();
    }
    if (relaunchSuspended) return;
    ensure('watchdog_recovery').catch(() => {});
  }

  // ------------------------------------------------------------------
  // public API
  // ------------------------------------------------------------------

  return {
    start() {
      if (shuttingDown) return this;
      if (!enabled) return this;
      if (!acquireGatewayLock()) return this;
      cleanupLaunchStates();
      adoptExisting();
      syncActive();
      if (active.size > 0) beginLifecycle();
      if (active.size > 0 && !ownedAlive() && !relaunchSuspended) ensure('startup_active_jobs').catch(() => {});
      watchdogTimer = schedulerImpl.setInterval(watchdog, watchdogMs);
      return this;
    },

    async onJobRunning(job) {
      if (!enabled || passive || shuttingDown || !relevant(job)) return null;
      // Only the first relevant job after the previous lifecycle fully closed
      // starts a fresh retry budget. Concurrent jobs and jobs arriving during
      // idle grace continue the existing budget.
      if (!lifecycleOpen) beginLifecycle();
      clearIdle();
      active.set(job.jobId, job);
      return ensure(`job_running:${job.jobId}`);
    },

    onJobTerminal(jobId) {
      try {
        active.delete(jobId);
        syncActive();
        audit({ event: 'monitor.job_terminal', jobId, active: active.size });
        // Keep the lifecycle open through the idle grace period, even if the
        // monitor is already gone, so a job arriving during grace does not get
        // a fresh retry budget. The idle timer closes the lifecycle.
        if (active.size === 0 && lifecycleOpen && idleTimer === null) scheduleIdleClose();
      } catch (error) {
        audit({ event: 'monitor.terminal_check_failed', jobId, error: String(error.message || error).slice(0, 200) });
      }
    },

    async refresh() {
      syncActive();
      if (active.size === 0) {
        if (idleTimer === null && (ownedAlive() || lifecycleOpen)) scheduleIdleClose();
      } else {
        if (!lifecycleOpen) beginLifecycle();
        clearIdle();
        await ensure('refresh_active_jobs');
      }
    },

    async shutdown() {
      if (shuttingDown) return;
      shuttingDown = true;
      clearIdle();
      if (watchdogTimer !== null) {
        schedulerImpl.clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      if (launching) {
        await Promise.race([launching.catch(() => {}), delay(shutdownWaitMs)]);
      }
      await closeOwned('gateway_shutdown');
      releaseGatewayLock();
    },

    shutdownSync() {
      if (shuttingDown) return;
      shuttingDown = true;
      clearIdle();
      if (watchdogTimer !== null) {
        schedulerImpl.clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      closeOwned('gateway_shutdown', { sync: true }).catch(() => {});
      releaseGatewayLock();
    },

    stats() {
      return {
        enabled,
        disabledReason: enabled ? null : disabledReason,
        passive,
        agents: [...agentSet],
        active: active.size,
        owned: owned ? { pid: owned.pid, sessionId: owned.sessionId } : null,
        idleGraceMs,
        lifecycleOpen,
        spawnAttempts,
        relaunchesUsed: Math.max(0, spawnAttempts - 1),
        relaunchSuspended,
        ...stats
      };
    },

    _test: { ensure, closeOwned, adoptExisting, get owned() { return owned; }, get active() { return active; }, get passive() { return passive; } }
  };
}
