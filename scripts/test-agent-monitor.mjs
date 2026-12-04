// Deterministic lifecycle tests for Trigger C (auto-launch EIMS Agent Monitor).
// Uses a fake process adapter/scheduler/store; never touches real processes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createAgentMonitorManager } from '../gateway/lib/agent-monitor-manager.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const EVIDENCE = path.join(REPO, 'evidence', 'v7-agent-monitor-lifecycle.json');
const INTEGRATION = process.argv.includes('--integration');

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}

function fakeScheduler() {
  let now = Date.now();
  let seq = 1;
  const timeouts = new Map();
  const intervals = new Map();
  async function advance(ms) {
    const target = now + ms;
    let guard = 0;
    while (guard++ < 500) {
      const due = [...timeouts.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      timeouts.delete(id);
      now = timer.at;
      await timer.fn();
    }
    for (const timer of intervals.values()) {
      while (timer.at <= target) {
        timer.at += timer.ms;
        now = Math.min(timer.at, target);
        timer.fn();
      }
    }
    now = target;
  }
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = seq++; timeouts.set(id, { fn, at: now + Math.max(0, ms) }); return id; },
    clearTimeout: (id) => timeouts.delete(id),
    setInterval: (fn, ms) => { const id = seq++; intervals.set(id, { fn, at: now + Math.max(1, ms), ms: Math.max(1, ms) }); return id; },
    clearInterval: (id) => intervals.delete(id),
    advance,
    timeouts,
    intervals
  };
}

function fakeAdapter(scheduler) {
  const procs = new Map();
  const leases = new Set();
  const state = { spawns: [], closes: [], nextPid: 2000, failLaunch: false, slowSpawn: false };
  let releaseSpawn = null;
  return {
    state,
    procs,
    leases,
    releaseSpawn() {
      const release = releaseSpawn;
      releaseSpawn = null;
      if (release) release();
    },
    async spawnVisible({ leaseFile }) {
      if (state.failLaunch) throw new Error('FAKE_LAUNCH_FAILED');
      if (state.slowSpawn) {
        await new Promise((resolve) => { releaseSpawn = resolve; });
      }
      const pid = state.nextPid++;
      const startTime = new Date(scheduler.now()).toISOString();
      procs.set(pid, { alive: true, startTime, leaseFile });
      leases.add(leaseFile);
      state.spawns.push(pid);
      return { pid, startTime, leaseFile };
    },
    identity(pid) {
      const record = procs.get(pid);
      if (!record || !record.alive) return { alive: false, startTime: null };
      return { alive: true, startTime: record.startTime };
    },
    isLeaseHeld(leaseFile) { return leases.has(leaseFile); },
    close(pid, options) {
      state.closes.push({ pid, options });
      const record = procs.get(pid);
      if (record) {
        record.alive = false;
        leases.delete(record.leaseFile);
      }
    },
    kill(pid) {
      const record = procs.get(pid);
      if (record) {
        record.alive = false;
        leases.delete(record.leaseFile);
      }
    }
  };
}

function fakeStore() {
  return {
    jobs: [],
    list() { return this.jobs; }
  };
}

function makeManager({ stateDir, scheduler, adapter, store, audit = [], agents, idleGraceMs = 1000, enabled = true, processId, isPidAlive } = {}) {
  return createAgentMonitorManager({
    sessionId: 'session-a',
    processId,
    isPidAlive,
    stateDir: stateDir || fs.mkdtempSync(path.join(os.tmpdir(), 'mon-')),
    scriptPath: 'C:\\fake\\Watch.ps1',
    launcherPath: 'C:\\fake\\launch.ps1',
    artifactRoot: 'C:\\fake\\artifacts',
    agents: agents || ['claude_code', 'opencode'],
    idleGraceMs,
    pollSeconds: 2,
    maxRelaunchAttempts: 3,
    watchdogMs: 5000,
    enabled,
    adapter,
    scheduler,
    clock: { now: () => scheduler.now() },
    store,
    projectIds: () => ['eims'],
    audit: (entry) => audit.push(entry)
  });
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const flushAll = async (turns = 8) => {
  for (let index = 0; index < turns; index += 1) await flush();
};

function auditEvents(audit, event) {
  return audit.filter((entry) => entry.event === event);
}

// Drive the watchdog until the cumulative budget is exhausted. Each tick after
// a killed monitor consumes one spawn attempt; the tick after the last allowed
// spawn records monitor.relaunch_aborted.
async function exhaustBudget({ scheduler, adapter, manager, advanceMs = 6000 }) {
  for (let index = 0; index < 4; index += 1) {
    const pid = manager.stats().owned ? manager.stats().owned.pid : null;
    if (pid) adapter.kill(pid);
    await scheduler.advance(advanceMs);
    await flushAll();
  }
}

async function unitTests() {
  await check('startup_no_active_jobs_no_launch', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store });
    manager.start();
    await flush();
    assert.equal(adapter.state.spawns.length, 0);
    await manager.shutdown();
  });

  await check('first_running_job_launches_once', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store });
    manager.start();
    const job = { jobId: 'j1', projectId: 'eims', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    await flush();
    assert.equal(adapter.state.spawns.length, 1);
    await manager.shutdown();
  });

  await check('second_running_job_no_duplicate', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store });
    manager.start();
    const a = { jobId: 'a', kind: 'agent', agentId: 'claude_code', status: 'running' };
    const b = { jobId: 'b', kind: 'agent', agentId: 'opencode', status: 'running' };
    store.jobs = [a, b];
    await manager.onJobRunning(a);
    await manager.onJobRunning(b);
    await flush();
    assert.equal(adapter.state.spawns.length, 1);
    await manager.shutdown();
  });

  await check('one_of_two_finishes_keeps_monitor', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store, idleGraceMs: 1000 });
    manager.start();
    const a = { jobId: 'a', kind: 'agent', agentId: 'claude_code', status: 'running' };
    const b = { jobId: 'b', kind: 'agent', agentId: 'opencode', status: 'running' };
    store.jobs = [a, b];
    await manager.onJobRunning(a);
    await manager.onJobRunning(b);
    store.jobs = [a];
    manager.onJobTerminal('b');
    await scheduler.advance(2000);
    assert.equal(adapter.state.closes.length, 0);
    await manager.shutdown();
  });

  await check('last_finish_closes_after_grace', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store, idleGraceMs: 1000 });
    manager.start();
    const a = { jobId: 'a', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [a];
    await manager.onJobRunning(a);
    store.jobs = [];
    manager.onJobTerminal('a');
    await scheduler.advance(500);
    assert.equal(adapter.state.closes.length, 0, 'must wait for grace');
    await scheduler.advance(700);
    assert.equal(adapter.state.closes.length, 1);
    assert.equal(adapter.state.closes[0].options.graceful, true);
    await manager.shutdown();
  });

  await check('new_job_during_grace_cancels_close', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store, idleGraceMs: 1000 });
    manager.start();
    const a = { jobId: 'a', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [a];
    await manager.onJobRunning(a);
    store.jobs = [];
    manager.onJobTerminal('a');
    await scheduler.advance(400);
    const b = { jobId: 'b', kind: 'agent', agentId: 'opencode', status: 'running' };
    store.jobs = [b];
    await manager.onJobRunning(b);
    await scheduler.advance(2000);
    assert.equal(adapter.state.closes.length, 0);
    await manager.shutdown();
  });

  await check('terminal_failure_cancel_timeout_paths_are_cleaned', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store, idleGraceMs: 100 });
    manager.start();
    for (const status of ['failed', 'cancelled', 'timed_out', 'interrupted']) {
      const job = { jobId: status, kind: 'agent', agentId: 'claude_code', status: 'running' };
      store.jobs = [job];
      await manager.onJobRunning(job);
      store.jobs = [];
      manager.onJobTerminal(status);
      await scheduler.advance(200);
    }
    assert.equal(manager.stats().active, 0);
    await manager.shutdown();
  });

  await check('non_monitor_agent_does_not_launch', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store });
    manager.start();
    const job = { jobId: 'c', kind: 'agent', agentId: 'codex', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    await flush();
    assert.equal(adapter.state.spawns.length, 0);
    await manager.shutdown();
  });

  await check('concurrent_starts_single_launch', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store });
    manager.start();
    const jobs = Array.from({ length: 6 }, (_, i) => ({ jobId: `c${i}`, kind: 'agent', agentId: 'claude_code', status: 'running' }));
    store.jobs = jobs;
    await Promise.all(jobs.map((job) => manager.onJobRunning(job)));
    await flush();
    assert.equal(adapter.state.spawns.length, 1);
    await manager.shutdown();
  });

  await check('launch_failure_does_not_throw', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    adapter.state.failLaunch = true;
    const audit = [];
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const job = { jobId: 'x', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    await flush();
    assert.equal(manager.stats().launchFailures, 1);
    assert.ok(audit.some((entry) => entry.event === 'monitor.launch_failed'));
    await manager.shutdown();
  });

  await check('shutdown_closes_only_owned', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store });
    manager.start();
    const job = { jobId: 's', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    const ownedPid = manager.stats().owned.pid;
    const unrelated = 9999;
    await manager.shutdown();
    assert.deepEqual(adapter.state.closes.map((entry) => entry.pid), [ownedPid]);
    assert.ok(!adapter.state.closes.some((entry) => entry.pid === unrelated));
  });

  await check('restart_adopts_live_monitor', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-adopt-'));
    const first = makeManager({ stateDir, scheduler, adapter, store });
    first.start();
    const job = { jobId: 'r', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await first.onJobRunning(job);
    const pid = first.stats().owned.pid;
    // Simulate an abrupt gateway exit: do not call shutdown.
    const second = makeManager({ stateDir, scheduler, adapter, store });
    second.start();
    await flush();
    assert.equal(second.stats().adopted, 1);
    assert.equal(adapter.state.spawns.length, 1);
    assert.equal(second.stats().owned.pid, pid);
    await second.shutdown();
  });

  await check('stale_pid_lock_is_not_killed', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-stale-'));
    fs.mkdirSync(path.join(stateDir, 'monitor'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'monitor', 'lock.json'), JSON.stringify({
      sessionId: 'old', pid: 424242, startTime: new Date(scheduler.now()).toISOString(), nonce: 'x'
    }));
    const manager = makeManager({ stateDir, scheduler, adapter, store });
    manager.start();
    await flush();
    assert.equal(adapter.state.closes.length, 0);
    const job = { jobId: 'n', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    assert.equal(adapter.state.spawns.length, 1);
    await manager.shutdown();
  });

  await check('pid_reuse_start_time_mismatch_never_closed', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-reuse-'));
    fs.mkdirSync(path.join(stateDir, 'monitor'), { recursive: true });
    adapter.procs.set(777, { alive: true, startTime: new Date(scheduler.now() - 60000).toISOString() });
    fs.writeFileSync(path.join(stateDir, 'monitor', 'lock.json'), JSON.stringify({
      sessionId: 'old', pid: 777, startTime: new Date(scheduler.now()).toISOString(), nonce: 'x'
    }));
    const manager = makeManager({ stateDir, scheduler, adapter, store });
    manager.start();
    await flush();
    assert.equal(adapter.state.closes.length, 0, 'reused pid must not be closed');
    assert.equal(manager.stats().adopted, 0);
    await manager.shutdown();
    assert.equal(adapter.state.closes.length, 0);
  });

  await check('watchdog_relaunch_is_bounded', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store });
    manager.start();
    const job = { jobId: 'w', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    for (let i = 0; i < 4; i += 1) {
      const pid = manager.stats().owned ? manager.stats().owned.pid : null;
      if (pid) adapter.kill(pid);
      await scheduler.advance(5000);
      await flush();
    }
    assert.equal(adapter.state.spawns.length, 4, '1 launch + 3 bounded relaunches');
    assert.ok(manager.stats().relaunches <= 3);
    await manager.shutdown();
  });

  await check('second_gateway_is_passive', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-multi-'));
    const first = makeManager({ stateDir, scheduler, adapter, store, processId: 111 });
    first.start();
    const job = { jobId: 'm', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await first.onJobRunning(job);
    const second = makeManager({ stateDir, scheduler, adapter, store, processId: 222, isPidAlive: (pid) => pid === 111 });
    second.start();
    await flush();
    assert.equal(second.stats().passive, true);
    assert.equal(adapter.state.spawns.length, 1);
    const closesBefore = adapter.state.closes.length;
    await second.shutdown();
    assert.equal(adapter.state.closes.length, closesBefore, 'passive instance must not close the owner monitor');
    await first.shutdown();
  });

  await check('orphan_adoption_prefers_lock_nonce', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-nonce-'));
    const monitorDir = path.join(stateDir, 'monitor');
    fs.mkdirSync(monitorDir, { recursive: true });
    const lease = path.join(monitorDir, 'monitor.lease');
    fs.writeFileSync(lease, '');
    adapter.leases.add(lease);
    adapter.procs.set(600, { alive: true, startTime: new Date(scheduler.now()).toISOString(), leaseFile: lease });
    adapter.procs.set(601, { alive: true, startTime: new Date(scheduler.now()).toISOString(), leaseFile: lease });
    fs.writeFileSync(path.join(monitorDir, 'launch-preferred.json'), JSON.stringify({ pid: 600, nonce: 'preferred', startedAt: new Date(scheduler.now()).toISOString() }));
    fs.writeFileSync(path.join(monitorDir, 'launch-stale.json'), JSON.stringify({ pid: 601, nonce: 'stale', startedAt: new Date(scheduler.now()).toISOString() }));
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(path.join(monitorDir, 'launch-stale.json'), future, future);
    fs.writeFileSync(path.join(monitorDir, 'lock.json'), JSON.stringify({
      sessionId: 'old-session', status: 'launching', nonce: 'preferred', leaseFile: lease, pid: null
    }));
    const manager = makeManager({ stateDir, scheduler, adapter, store, isPidAlive: () => true });
    manager.start();
    await flush();
    assert.equal(manager.stats().owned.pid, 600);
    await manager.shutdown();
  });

  await check('orphan_lease_adopted', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-orphan-'));
    const monitorDir = path.join(stateDir, 'monitor');
    fs.mkdirSync(monitorDir, { recursive: true });
    const lease = path.join(monitorDir, 'monitor.lease');
    fs.writeFileSync(lease, '');
    adapter.leases.add(lease);
    adapter.procs.set(500, { alive: true, startTime: new Date(scheduler.now()).toISOString(), leaseFile: lease });
    fs.writeFileSync(path.join(monitorDir, 'launch-orphan.json'), JSON.stringify({
      pid: 500, startedAt: new Date(scheduler.now()).toISOString(), nonce: 'orphan', launchedAt: new Date(scheduler.now()).toISOString()
    }));
    const manager = makeManager({ stateDir, scheduler, adapter, store, isPidAlive: (pid) => pid === 500 });
    manager.start();
    await flush();
    assert.equal(manager.stats().adopted, 1);
    assert.equal(manager.stats().orphanAdoptions, 1);
    assert.equal(adapter.state.spawns.length, 0);
    assert.equal(manager.stats().owned.pid, 500);
    await manager.shutdown();
  });

  await check('relaunch_budget_latch_after_three', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const job = { jobId: 'latch', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    await exhaustBudget({ scheduler, adapter, manager });
    const stats = manager.stats();
    assert.equal(adapter.state.spawns.length, 4, 'initial launch + 3 relaunches');
    assert.equal(stats.relaunches, 3);
    assert.equal(stats.relaunchSuspended, true);
    assert.equal(stats.spawnAttempts, 4);
    assert.equal(auditEvents(audit, 'monitor.relaunch').length, 3);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('relaunch_fourth_attempt_blocked', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const job = { jobId: 'blocked', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    await exhaustBudget({ scheduler, adapter, manager });
    await scheduler.advance(30000);
    await flushAll();
    assert.equal(adapter.state.spawns.length, 4, 'no fifth spawn after the latch');
    assert.equal(manager.stats().spawnAttempts, 4);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('relaunch_budget_survives_time_gaps', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const job = { jobId: 'spaced', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    // More than the old 60 s window between every attempt: a sliding window
    // would prune the history and never latch.
    await exhaustBudget({ scheduler, adapter, manager, advanceMs: 61000 });
    const stats = manager.stats();
    assert.equal(adapter.state.spawns.length, 4);
    assert.equal(stats.relaunchSuspended, true);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('slow_launch_cannot_reset_budget', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const job = { jobId: 'slow', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    adapter.state.slowSpawn = true;
    adapter.kill(manager.stats().owned.pid);
    await scheduler.advance(61000);
    await flushAll();
    // The relaunch is in flight across more than the old window; the attempt is
    // already charged and must not be forgotten.
    assert.equal(manager.stats().spawnAttempts, 2);
    assert.equal(manager.stats().relaunchSuspended, false);
    adapter.state.slowSpawn = false;
    adapter.releaseSpawn();
    await flushAll();
    assert.equal(adapter.state.spawns.length, 2);
    for (let index = 0; index < 3; index += 1) {
      adapter.kill(manager.stats().owned.pid);
      await scheduler.advance(61000);
      await flushAll();
    }
    assert.equal(adapter.state.spawns.length, 4);
    assert.equal(manager.stats().relaunchSuspended, true);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('relaunch_aborted_emitted_once', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const job = { jobId: 'once', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    await exhaustBudget({ scheduler, adapter, manager });
    await scheduler.advance(60000);
    await flushAll();
    await scheduler.advance(60000);
    await flushAll();
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    assert.equal(adapter.state.spawns.length, 4);
    await manager.shutdown();
  });

  await check('second_concurrent_job_does_not_reset_budget', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const a = { jobId: 'a', kind: 'agent', agentId: 'claude_code', status: 'running' };
    const b = { jobId: 'b', kind: 'agent', agentId: 'opencode', status: 'running' };
    store.jobs = [a];
    await manager.onJobRunning(a);
    await exhaustBudget({ scheduler, adapter, manager });
    store.jobs = [a, b];
    await manager.onJobRunning(b);
    await flushAll();
    const stats = manager.stats();
    assert.equal(stats.lifecycleOpen, true);
    assert.equal(stats.spawnAttempts, 4, 'second job must not refill the budget');
    assert.equal(stats.relaunchSuspended, true);
    assert.equal(adapter.state.spawns.length, 4);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('partial_finish_does_not_reset_budget', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const a = { jobId: 'a', kind: 'agent', agentId: 'claude_code', status: 'running' };
    const b = { jobId: 'b', kind: 'agent', agentId: 'opencode', status: 'running' };
    store.jobs = [a];
    await manager.onJobRunning(a);
    await exhaustBudget({ scheduler, adapter, manager });
    store.jobs = [a, b];
    await manager.onJobRunning(b);
    store.jobs = [b];
    manager.onJobTerminal('a');
    await scheduler.advance(6000);
    await flushAll();
    const stats = manager.stats();
    assert.equal(stats.active, 1, 'b is still active');
    assert.equal(stats.lifecycleOpen, true);
    assert.equal(stats.spawnAttempts, 4);
    assert.equal(stats.relaunchSuspended, true);
    assert.equal(adapter.state.spawns.length, 4);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('grace_period_job_does_not_reset_budget', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit, idleGraceMs: 1000 });
    manager.start();
    const a = { jobId: 'a', kind: 'agent', agentId: 'claude_code', status: 'running' };
    const b = { jobId: 'b', kind: 'agent', agentId: 'opencode', status: 'running' };
    store.jobs = [a];
    await manager.onJobRunning(a);
    await exhaustBudget({ scheduler, adapter, manager });
    store.jobs = [];
    manager.onJobTerminal('a');
    await scheduler.advance(100); // inside the idle grace
    store.jobs = [b];
    await manager.onJobRunning(b);
    await flushAll();
    const stats = manager.stats();
    assert.equal(stats.lifecycleOpen, true);
    assert.equal(stats.spawnAttempts, 4, 'grace-period job continues the lifecycle');
    assert.equal(stats.relaunchSuspended, true);
    assert.equal(adapter.state.spawns.length, 4);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('fresh_lifecycle_resets_budget', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit, idleGraceMs: 1000 });
    manager.start();
    const a = { jobId: 'a', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [a];
    await manager.onJobRunning(a);
    await exhaustBudget({ scheduler, adapter, manager });
    store.jobs = [];
    manager.onJobTerminal('a');
    await scheduler.advance(2000); // grace elapses, lifecycle closes
    await flushAll();
    assert.equal(manager.stats().lifecycleOpen, false);
    const b = { jobId: 'b', kind: 'agent', agentId: 'opencode', status: 'running' };
    store.jobs = [b];
    await manager.onJobRunning(b);
    await flushAll();
    const stats = manager.stats();
    assert.equal(stats.lifecycleOpen, true);
    assert.equal(stats.spawnAttempts, 1, 'a genuinely new lifecycle gets a fresh budget');
    assert.equal(stats.relaunchSuspended, false);
    assert.equal(adapter.state.spawns.length, 5, 'new lifecycle launches again');
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('early_exit_does_not_block_job', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const job = { jobId: 'early', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    adapter.kill(manager.stats().owned.pid);
    await scheduler.advance(6000);
    await flushAll();
    assert.equal(manager.stats().active, 1, 'agent job is unaffected by monitor exit');
    await exhaustBudget({ scheduler, adapter, manager });
    await scheduler.advance(30000);
    await flushAll();
    assert.equal(adapter.state.spawns.length, 4, 'recovery stays bounded');
    assert.equal(manager.stats().active, 1);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('launch_failure_recovery_is_bounded', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const audit = [];
    adapter.state.failLaunch = true;
    const manager = makeManager({ scheduler, adapter, store, audit });
    manager.start();
    const job = { jobId: 'fail', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    await flushAll();
    assert.equal(manager.stats().active, 1, 'agent job is unaffected by monitor failure');
    for (let index = 0; index < 6; index += 1) {
      await scheduler.advance(6000);
      await flushAll();
    }
    const stats = manager.stats();
    assert.equal(adapter.state.spawns.length, 0, 'no successful spawn');
    assert.equal(stats.spawnAttempts, 4, 'failures still consume the cumulative budget');
    assert.equal(stats.relaunchSuspended, true);
    assert.equal(auditEvents(audit, 'monitor.launch_failed').length, 4);
    assert.equal(auditEvents(audit, 'monitor.relaunch_aborted').length, 1);
    await manager.shutdown();
  });

  await check('startup_with_only_historical_jobs_no_launch', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    store.jobs = [
      { jobId: 'old1', kind: 'agent', agentId: 'claude_code', status: 'completed' },
      { jobId: 'old2', kind: 'agent', agentId: 'opencode', status: 'failed' }
    ];
    const manager = makeManager({ scheduler, adapter, store });
    manager.start();
    await flush();
    assert.equal(adapter.state.spawns.length, 0);
    assert.equal(manager.stats().lifecycleOpen, false);
    assert.equal(manager.stats().spawnAttempts, 0);
    await manager.shutdown();
  });

  await check('disabled_monitor_never_launches', async () => {
    const scheduler = fakeScheduler();
    const adapter = fakeAdapter(scheduler);
    const store = fakeStore();
    const manager = makeManager({ scheduler, adapter, store, enabled: false });
    manager.start();
    const job = { jobId: 'd', kind: 'agent', agentId: 'claude_code', status: 'running' };
    store.jobs = [job];
    await manager.onJobRunning(job);
    assert.equal(adapter.state.spawns.length, 0);
    await manager.shutdown();
  });
}

async function integration() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-int-'));
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'mon int-'));
  const store = fakeStore();
  const manager = createAgentMonitorManager({
    sessionId: 'integration',
    stateDir,
    scriptPath: 'C:\\Users\\MewMew\\Desktop\\Co-op\\EIMS\\scripts\\agent-monitor\\Watch-EimsAgentJobs.ps1',
    launcherPath: path.join(REPO, 'gateway', 'scripts', 'monitor-launch.ps1'),
    artifactRoot: artifacts,
    agents: ['claude_code'],
    idleGraceMs: 3000,
    pollSeconds: 1,
    enabled: true,
    adapter: (await import('../gateway/lib/monitor-process.mjs')).createWindowsMonitorAdapter(),
    store,
    projectIds: () => ['eims'],
    audit: (entry) => console.log('audit', JSON.stringify(entry))
  });
  manager.start();
  console.log('integration: started');
  const job = { jobId: 'integration', kind: 'agent', agentId: 'claude_code', status: 'running' };
  store.jobs = [job];
  await manager.onJobRunning(job);
  console.log('integration: onJobRunning returned', JSON.stringify(manager.stats()));
  await new Promise((r) => setTimeout(r, 3000));
  const stats = manager.stats();
  if (!stats.owned) throw new Error('monitor did not launch');
  const pid = stats.owned.pid;
  const probe = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class W { [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole(); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint p); [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); }'; [void][W]::FreeConsole(); $ok=[W]::AttachConsole(${pid}); $h=[W]::GetConsoleWindow(); if($ok -and $h -ne [IntPtr]::Zero){ "$([int64]$h)|$([W]::IsWindowVisible($h))" } else { "no-console" }`
  ], { encoding: 'utf8', timeout: 15000 });
  const raw = String(probe.stdout || '').trim();
  const [handle, visible] = raw.split('|');
  results.push({
    name: 'integration.visible_console',
    status: handle && handle !== 'no-console' && visible === 'True' ? 'PASS' : 'FAIL',
    detail: { pid, handle: handle || null, visible: visible || null, raw }
  });
  console.log(`${handle && handle !== 'no-console' && visible === 'True' ? 'PASS' : 'FAIL'}  integration.visible_console ${raw}`);
  store.jobs = [];
  manager.onJobTerminal('integration');
  await new Promise((r) => setTimeout(r, 5000));
  const closed = !manager.stats().owned;
  results.push({ name: 'integration.idle_close', status: closed ? 'PASS' : 'FAIL', detail: { closed } });
  console.log(`${closed ? 'PASS' : 'FAIL'}  integration.idle_close`);
  await manager.shutdown();
}

async function main() {
  if (INTEGRATION) {
    await integration();
  } else {
    await unitTests();
  }
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const evidence = {
    version: 'v7',
    observedUtc: new Date().toISOString(),
    mode: INTEGRATION ? 'windows-visible-console-integration' : 'deterministic-fake-adapter',
    summary: { total: results.length, passed, failed },
    checks: results
  };
  if (INTEGRATION) {
    fs.writeFileSync(path.join(REPO, 'evidence', 'v7-agent-monitor-integration.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  } else {
    fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('Harness crashed:', error);
  process.exitCode = 1;
});
