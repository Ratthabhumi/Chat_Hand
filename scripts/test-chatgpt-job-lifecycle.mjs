// ChatGPT Job Lifecycle End-to-End Integration Acceptance Suite (V6.0).
//
// Proves every acceptance criterion for ChatGPT job management over MCP:
//   - MCP tool registration & JSON Schema validity for jobs.list / jobs.wait /
//     jobs.get_result / jobs.ack_result
//   - Agent monitor script resolution (enabled when present, disabledReason when missing/env)
//   - Full synthetic lifecycle: agent.run -> jobs.list -> jobs.wait -> jobs.get_result -> jobs.ack_result
//   - Status transitions: running -> completed (succeeded alias), failed, cancelled, wait timeout
//   - Unread acknowledgement fail-closed (RESULT_NOT_RETRIEVED) & post-retrieval idempotency
//   - Project selection (default eims preserved) & two-project isolation (1st_tour vs eims)
//   - Cross-session isolation + local approval flow
//   - Concurrent polling + MCP relay restart persistence
//   - Non-destructive verification against real existing job cf17880e-2de5-4774-b6ee-d8da18852ac3
//     (when present in %LOCALAPPDATA%\ChatHandControlPlane, tested via isolated temp copy)
//
// Usage: node scripts/test-chatgpt-job-lifecycle.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const APPROVE = path.join(REPO, 'gateway', 'approve.mjs');
const POLICY = path.join(REPO, 'gateway', 'policy.json');
const STUB = path.join(REPO, 'gateway', 'test-fixtures', 'stub-agent.mjs');
const EVIDENCE = path.join(REPO, 'evidence', 'v6-chatgpt-job-lifecycle.json');

const ROOT = path.join(os.tmpdir(), `chathand-e2e-${randomUUID()}`);
const STATE = path.join(ROOT, 'state');
const PROFILES = path.join(ROOT, 'projects');
const WORK_EIMS = path.join(ROOT, 'eims');
const WORK_TOUR = path.join(ROOT, '1st_tour');
const FAKE_MONITOR_SCRIPT = path.join(WORK_EIMS, 'scripts', 'agent-monitor', 'Watch-EimsAgentJobs.ps1');

const results = [];
let ROUTING_FILE = null;
let REGISTRY_FILE = null;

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

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(from, to);
    else fs.copyFileSync(from, to);
  }
}

function setup() {
  for (const dir of [STATE, PROFILES, WORK_EIMS, WORK_TOUR, path.dirname(FAKE_MONITOR_SCRIPT)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.join(WORK_EIMS, 'work'), { recursive: true });
  fs.mkdirSync(path.join(WORK_TOUR, 'work'), { recursive: true });
  fs.writeFileSync(path.join(WORK_EIMS, 'README.md'), 'synthetic eims workspace\n', 'utf8');
  fs.writeFileSync(path.join(WORK_TOUR, 'README.md'), 'synthetic 1st_tour workspace\n', 'utf8');
  fs.writeFileSync(FAKE_MONITOR_SCRIPT, '# synthetic monitor script placeholder\n', 'utf8');

  const profile = (id, workspace) => ({
    id,
    displayName: id,
    enabled: true,
    workspace,
    testRoots: ['tests'],
    denyFileGlobs: ['.env', '.git', '.git/**', '**/*.key'],
    allowFileGlobs: [],
    allowedCommands: [],
    allowedAgents: ['stub_ok', 'stub_fail', 'stub_sleep', 'stub_big', 'claude_code'],
    allowedRoles: ['read_only', 'writer']
  });
  fs.writeFileSync(path.join(PROFILES, 'eims.json'), JSON.stringify(profile('eims', WORK_EIMS)));
  fs.writeFileSync(path.join(PROFILES, '1st_tour.json'), JSON.stringify(profile('1st_tour', WORK_TOUR)));

  const node = process.execPath;
  const makeAgent = (behavior) => ({
    displayName: `Stub ${behavior}`,
    executable: node,
    versionArgs: ['--version'],
    versionPattern: 'v\\d+',
    modes: {
      read_only: { args: [STUB, behavior, '{prompt}'], maxTimeoutSec: 60 },
      writer: { args: [STUB, behavior, '{prompt}'], maxTimeoutSec: 60 }
    }
  });
  const registry = {
    agents: {
      stub_ok: makeAgent('ok'),
      stub_fail: makeAgent('fail'),
      stub_sleep: makeAgent('sleep'),
      stub_big: makeAgent('big-output'),
      claude_code: makeAgent('ok')
    }
  };
  for (const agent of Object.values(registry.agents)) {
    for (const mode of Object.values(agent.modes || {})) {
      mode.args = [...mode.args, '--model', 'stub/model-ok'];
    }
  }
  REGISTRY_FILE = path.join(ROOT, 'agents.json');
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(registry, null, 2));

  const routing = {
    schemaVersion: 1,
    policyVersion: 'test.1',
    enforcement: { outputTokenCap: 'unsupported', maxOutputTokens: null },
    allowedModels: ['stub/model-ok'],
    agents: Object.fromEntries(Object.keys(registry.agents).map((id) => [
      id,
      {
        read_only: { model: 'stub/model-ok', modelSource: 'pinned', purpose: 'synthetic harness', timeoutSec: 60, fallbacks: [] },
        writer: { model: 'stub/model-ok', modelSource: 'pinned', purpose: 'synthetic harness', timeoutSec: 60, fallbacks: [] }
      }
    ]))
  };
  ROUTING_FILE = path.join(ROOT, 'model-routing.json');
  fs.writeFileSync(ROUTING_FILE, JSON.stringify(routing, null, 2));
}

function startClient({ stateDir = STATE, extraEnv = {} } = {}) {
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: {
      ...process.env,
      CHATHAND_STATE_DIR: stateDir,
      CHATHAND_PROJECTS_DIR: PROFILES,
      CHATHAND_AGENTS_FILE: REGISTRY_FILE,
      CHATHAND_ROUTING: ROUTING_FILE,
      CHATHAND_POLICY: POLICY,
      CHATHAND_PROJECT: 'eims',
      CHATHAND_MONITOR: '0',
      CHATHAND_RELAY_MONITOR_MS: '250',
      CHATHAND_RELAY_STALE_MS: '2500',
      ...extraEnv
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  child.stderr.on('data', () => {});

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout ${method}`)); }, 30000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const call = async (name, args = {}, meta = undefined) => {
    const params = meta ? { name, arguments: args, _meta: meta } : { name, arguments: args };
    const msg = await rpc('tools/call', params);
    const text = msg.result?.content?.[0]?.text || '';
    let structured = null;
    try { structured = JSON.parse(text); } catch {}
    return { isError: Boolean(msg.result?.isError), text, structured, raw: msg };
  };

  const close = async () => {
    try { child.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill(); } catch {}; resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  };

  return { rpc, call, close };
}

function approve(id, stateDir = STATE) {
  const res = spawnSync(process.execPath, [APPROVE, id, '--approve'], {
    env: { ...process.env, CHATHAND_STATE_DIR: stateDir },
    encoding: 'utf8'
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
}

async function runSyntheticJob(client, { project = '1st_tour', agentId = 'stub_ok', role = 'read_only', scope = undefined, prompt = 'hello', taskTitle = 'Synthetic E2E Job', sessionMeta = undefined, timeoutSec = 30 } = {}) {
  const args = { project, agentId, role, prompt, taskTitle, timeoutSec };
  if (scope) args.scope = scope;
  const first = await client.call('agent.run', args, sessionMeta);
  assert.equal(first.structured?.status, 'approval_required', first.text);
  approve(first.structured.approvalId);
  const second = await client.call('agent.run', { ...args, approval_id: first.structured.approvalId }, sessionMeta);
  assert.equal(second.structured?.status, 'started', second.text);
  return second.structured.jobId;
}

async function main() {
  setup();
  const SESSION_A = { 'openai/session': 'session-alpha-e2e' };
  const SESSION_B = { 'openai/session': 'session-beta-e2e' };

  let client = startClient();
  try {
    const init = await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chatgpt-e2e', version: '1.0' } });
    assert.equal(init.result.serverInfo.name, 'chathand-control-plane');
    assert.equal(init.result.serverInfo.version, '7.0.0');

    // 1. MCP tool registration & schema validation
    await check('mcp.registration_and_schemas', async () => {
      const list = await client.rpc('tools/list', {});
      const tools = list.result.tools;
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const requiredTool of ['jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result']) {
        assert.ok(byName.has(requiredTool), `Missing MCP tool ${requiredTool}`);
        const schema = byName.get(requiredTool).inputSchema;
        assert.equal(schema.type, 'object');
        assert.equal(schema.additionalProperties, false);
      }
      assert.ok(byName.get('jobs.list').inputSchema.properties.agentId, 'jobs.list must expose agentId filter');
      assert.ok(byName.get('jobs.list').inputSchema.properties.project, 'jobs.list must expose project filter');
      assert.ok(byName.get('jobs.list').inputSchema.properties.status, 'jobs.list must expose status filter');
      assert.deepEqual(byName.get('jobs.wait').inputSchema.required, ['jobId']);
      assert.deepEqual(byName.get('jobs.get_result').inputSchema.required, ['jobId']);
      assert.deepEqual(byName.get('jobs.ack_result').inputSchema.required, ['jobId']);
      return { totalTools: tools.length, jobTools: ['jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result'] };
    });

    // 2. Agent monitor resolution (enabled when present vs disabledReason when missing/env)
    await check('monitor.dynamic_path_resolution_and_diagnostics', async () => {
      // Current client has CHATHAND_MONITOR=0 -> DISABLED_BY_ENV
      const statusEnv = await client.call('dwb_broker_status');
      assert.equal(statusEnv.structured.relay.agentMonitor.enabled, false);
      assert.equal(statusEnv.structured.relay.agentMonitor.disabledReason, 'DISABLED_BY_ENV');

      // Client without CHATHAND_MONITOR=0 resolves FAKE_MONITOR_SCRIPT from eims profile -> enabled=true
      const probeEnabled = startClient({ extraEnv: { CHATHAND_MONITOR: '' } });
      try {
        await probeEnabled.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe-enabled', version: '1' } });
        const st = await probeEnabled.call('dwb_broker_status');
        assert.equal(st.structured.relay.agentMonitor.enabled, true, st.text);
        assert.equal(st.structured.relay.agentMonitor.disabledReason, null);
      } finally {
        await probeEnabled.close();
      }

      // Client pointing to missing script -> enabled=false with MONITOR_SCRIPT_OR_LAUNCHER_MISSING
      const probeMissing = startClient({ extraEnv: { CHATHAND_MONITOR: '', CHATHAND_MONITOR_SCRIPT: path.join(ROOT, 'does-not-exist.ps1') } });
      try {
        await probeMissing.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe-missing', version: '1' } });
        const st = await probeMissing.call('dwb_broker_status');
        assert.equal(st.structured.relay.agentMonitor.enabled, false);
        assert.equal(st.structured.relay.agentMonitor.disabledReason, 'MONITOR_SCRIPT_OR_LAUNCHER_MISSING');
      } finally {
        await probeMissing.close();
      }
      return { resolvedFromEimsProfile: true, disabledReasonsVerified: ['DISABLED_BY_ENV', 'MONITOR_SCRIPT_OR_LAUNCHER_MISSING'] };
    });

    // 3. Default project preservation (eims)
    await check('project.default_eims_preserved', async () => {
      const listDefault = await client.call('jobs.list', {}, SESSION_A);
      assert.equal(listDefault.isError, false);
      assert.equal(listDefault.structured.project, 'eims');
      return { defaultProject: listDefault.structured.project };
    });

    // 4. Full synthetic E2E lifecycle + unread ack rejection + agentId/succeeded filter + idempotent ack
    let tourJobId = null;
    await check('lifecycle.synthetic_e2e_and_unread_ack_guard', async () => {
      tourJobId = await runSyntheticJob(client, {
        project: '1st_tour',
        agentId: 'stub_ok',
        prompt: 'lifecycle-ok-marker',
        taskTitle: 'E2E Success Job',
        sessionMeta: SESSION_A
      });

      // Wait until job finishes on disk without calling jobs.wait/get_result yet,
      // so we can prove jobs.ack_result refuses an UNREAD result!
      let listed = null;
      for (let i = 0; i < 40; i++) {
        const res = await client.call('jobs.list', { project: '1st_tour', agentId: 'stub_ok', status: 'succeeded' }, SESSION_A);
        const found = res.structured.jobs.find((j) => j.jobId === tourJobId);
        if (found && found.resultAvailable) { listed = found; break; }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(listed, 'Completed job must be discoverable via jobs.list with agentId & status=succeeded');
      assert.equal(listed.resultAvailable, true);
      assert.equal(listed.resultState, 'available');
      assert.equal(listed.retrievedAt, null);

      // Attempt ack BEFORE retrieval -> MUST fail closed with RESULT_NOT_RETRIEVED
      const ackUnread = await client.call('jobs.ack_result', { project: '1st_tour', jobId: tourJobId }, SESSION_A);
      assert.equal(ackUnread.isError, true, 'Unread result must not be acknowledged');
      assert.equal(ackUnread.structured.code, 'RESULT_NOT_RETRIEVED');

      // Retrieve via jobs.wait
      const waited = await client.call('jobs.wait', { project: '1st_tour', jobId: tourJobId, waitMs: 5000 }, SESSION_A);
      assert.equal(waited.isError, false, waited.text);
      assert.equal(waited.structured.job.status, 'completed');
      assert.equal(waited.structured.resultAvailable, true);

      // Retrieve via jobs.get_result
      const fetched = await client.call('jobs.get_result', { project: '1st_tour', jobId: tourJobId, stream: 'both' }, SESSION_A);
      assert.equal(fetched.isError, false, fetched.text);
      assert.ok(fetched.structured.streams.some((s) => s.stream === 'stdout' && s.content.includes('lifecycle-ok-marker')));
      assert.ok(fetched.structured.delivery.retrievedAt, 'retrievedAt must be set');

      // Acknowledge after retrieval (first time)
      const ack1 = await client.call('jobs.ack_result', { project: '1st_tour', jobId: tourJobId, note: 'verified by user' }, SESSION_A);
      assert.equal(ack1.isError, false, ack1.text);
      assert.equal(ack1.structured.status, 'acknowledged');
      assert.equal(ack1.structured.alreadyAcknowledged, false);

      // Duplicate acknowledgement must be idempotent and preserve original timestamp
      const ack2 = await client.call('jobs.ack_result', { project: '1st_tour', jobId: tourJobId, note: 'second call ignored' }, SESSION_A);
      assert.equal(ack2.isError, false, ack2.text);
      assert.equal(ack2.structured.alreadyAcknowledged, true);
      assert.equal(ack2.structured.acknowledgedAt, ack1.structured.acknowledgedAt);

      return { jobId: tourJobId, unreadRejected: 'RESULT_NOT_RETRIEVED', idempotentAckAt: ack1.structured.acknowledgedAt };
    });

    // 5. Large result pagination (no silent truncation)
    await check('lifecycle.paginated_result_no_silent_truncation', async () => {
      const jobId = await runSyntheticJob(client, { project: '1st_tour', agentId: 'stub_big', prompt: 'big', sessionMeta: SESSION_A });
      const waited = await client.call('jobs.wait', { project: '1st_tour', jobId, waitMs: 10000, inlineBytes: 4096 }, SESSION_A);
      assert.equal(waited.isError, false);
      const totalBytes = waited.structured.artifacts.stdout.bytes;
      const expectedSha = waited.structured.artifacts.stdout.sha256;
      assert.ok(totalBytes > 4096, `Expected >4096 bytes, got ${totalBytes}`);
      assert.equal(waited.structured.streams[0].eof, false, 'Must signal eof=false instead of silent truncation');

      let offset = 0;
      let combined = '';
      let pages = 0;
      while (true) {
        const page = await client.call('jobs.get_result', { project: '1st_tour', jobId, stream: 'stdout', offsetBytes: offset, maxBytes: 4096 }, SESSION_A);
        const s = page.structured.streams[0];
        combined += s.content;
        offset += s.returnedBytes;
        pages += 1;
        if (s.eof) break;
      }
      assert.equal(Buffer.byteLength(combined, 'utf8'), totalBytes);
      assert.equal(sha256(combined), expectedSha);
      return { totalBytes, pages, sha256Verified: true };
    });

    // 6. Failed job lifecycle
    await check('lifecycle.running_to_failed', async () => {
      const jobId = await runSyntheticJob(client, { project: '1st_tour', agentId: 'stub_fail', prompt: 'fail-me', sessionMeta: SESSION_A });
      const waited = await client.call('jobs.wait', { project: '1st_tour', jobId, waitMs: 10000 }, SESSION_A);
      assert.equal(waited.isError, false);
      assert.equal(waited.structured.job.status, 'failed');
      assert.notEqual(waited.structured.job.exitCode, 0);
      return { jobId, status: waited.structured.job.status, exitCode: waited.structured.job.exitCode };
    });

    // 7. Wait timeout + Result before completion + Running -> Cancelled + Writer lock release
    await check('lifecycle.timeout_early_get_and_cancel_releases_lock', async () => {
      const jobId = await runSyntheticJob(client, {
        project: '1st_tour',
        agentId: 'stub_sleep',
        role: 'writer',
        scope: ['work'],
        prompt: 'sleep-long',
        timeoutSec: 60,
        sessionMeta: SESSION_A
      });

      // Retrieval before completion must fail closed
      const early = await client.call('jobs.get_result', { project: '1st_tour', jobId }, SESSION_A);
      assert.equal(early.isError, true);
      assert.equal(early.structured.code, 'RESULT_NOT_AVAILABLE');

      // Wait timeout bounded
      const t0 = Date.now();
      const timed = await client.call('jobs.wait', { project: '1st_tour', jobId, waitMs: 1200 }, SESSION_A);
      const elapsed = Date.now() - t0;
      assert.equal(timed.isError, false);
      assert.equal(timed.structured.status, 'still_running');
      assert.ok(elapsed < 6000, `Expected bounded wait, took ${elapsed}ms`);

      // Cancel running writer job
      const cancelled = await client.call('agent.cancel', { project: '1st_tour', jobId }, SESSION_A);
      assert.equal(cancelled.isError, false, cancelled.text);

      // Wait sees cancelled status
      const afterCancel = await client.call('jobs.wait', { project: '1st_tour', jobId, waitMs: 10000 }, SESSION_A);
      assert.equal(afterCancel.isError, false, afterCancel.text);
      assert.equal(afterCancel.structured.job.status, 'cancelled');

      // Writer lock must now be released -> a new writer job can start cleanly
      const nextWriter = await runSyntheticJob(client, {
        project: '1st_tour',
        agentId: 'stub_ok',
        role: 'writer',
        scope: ['work'],
        prompt: 'after-cancel-lock-free',
        sessionMeta: SESSION_A
      });
      const done = await client.call('jobs.wait', { project: '1st_tour', jobId: nextWriter, waitMs: 10000 }, SESSION_A);
      assert.equal(done.structured.job.status, 'completed');
      return { cancelledJobId: jobId, elapsedWaitMs: elapsed, writerLockReleased: true };
    });

    // 8. Unknown job ID across wait / get_result / ack_result
    await check('lifecycle.unknown_job_id', async () => {
      for (const tool of ['jobs.wait', 'jobs.get_result', 'jobs.ack_result']) {
        const res = await client.call(tool, { project: '1st_tour', jobId: '00000000-0000-0000-0000-000000000000' }, SESSION_A);
        assert.equal(res.isError, true);
        assert.equal(res.structured.code, 'JOB_NOT_FOUND');
      }
      return { verifiedTools: ['jobs.wait', 'jobs.get_result', 'jobs.ack_result'] };
    });

    // 9. Cross-project isolation (1st_tour vs eims)
    await check('security.cross_project_isolation', async () => {
      const eimsJobId = await runSyntheticJob(client, { project: 'eims', agentId: 'stub_ok', prompt: 'eims-secret-boundary', sessionMeta: SESSION_A });
      await client.call('jobs.wait', { project: 'eims', jobId: eimsJobId, waitMs: 10000 }, SESSION_A);

      // 1st_tour cannot see eims job in list, wait, get_result, or ack_result
      const tourList = await client.call('jobs.list', { project: '1st_tour', scope: 'project' }, SESSION_A);
      assert.equal(tourList.structured.jobs.some((j) => j.jobId === eimsJobId), false, '1st_tour must never list eims job');
      for (const tool of ['jobs.wait', 'jobs.get_result', 'jobs.ack_result']) {
        const r1 = await client.call(tool, { project: '1st_tour', jobId: eimsJobId }, SESSION_A);
        assert.equal(r1.isError, true);
        assert.equal(r1.structured.code, 'JOB_NOT_FOUND');
        const r2 = await client.call(tool, { project: 'eims', jobId: tourJobId }, SESSION_A);
        assert.equal(r2.isError, true);
        assert.equal(r2.structured.code, 'JOB_NOT_FOUND');
      }
      return { eimsJobId, tourJobId, bidirectionalIsolation: true };
    });

    // 10. Cross-session isolation + local approval required
    await check('security.cross_session_isolation_and_approval', async () => {
      // Session B cannot read Session A's job without cross_session=true + approval
      const denied = await client.call('jobs.get_result', { project: '1st_tour', jobId: tourJobId }, SESSION_B);
      assert.equal(denied.isError, true);
      assert.equal(denied.structured.code, 'SESSION_SCOPE_DENIED');

      // Request cross_session -> approval_required
      const req = await client.call('jobs.get_result', { project: '1st_tour', jobId: tourJobId, cross_session: true }, SESSION_B);
      assert.equal(req.structured.status, 'approval_required');
      approve(req.structured.approvalId);

      // Replay with approval_id -> succeeds
      const ok = await client.call('jobs.get_result', { project: '1st_tour', jobId: tourJobId, cross_session: true, approval_id: req.structured.approvalId }, SESSION_B);
      assert.equal(ok.isError, false, ok.text);
      assert.equal(ok.structured.job.jobId, tourJobId);
      return { deniedCode: 'SESSION_SCOPE_DENIED', approvedCrossSessionRead: true };
    });

    // 11. Reliability: concurrent polling + MCP restart result persistence
    await check('reliability.concurrent_polling_and_restart_persistence', async () => {
      const jobId = await runSyntheticJob(client, { project: '1st_tour', agentId: 'stub_ok', prompt: 'restart-persist-marker', sessionMeta: SESSION_A });
      const [w1, w2] = await Promise.all([
        client.call('jobs.wait', { project: '1st_tour', jobId, waitMs: 10000 }, SESSION_A),
        client.call('jobs.wait', { project: '1st_tour', jobId, waitMs: 10000 }, SESSION_A)
      ]);
      assert.equal(w1.structured.job.status, 'completed');
      assert.equal(w2.structured.job.status, 'completed');
      assert.equal(w1.structured.resultId, w2.structured.resultId);

      // Restart MCP control plane server completely
      await client.close();
      client = startClient();
      await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chatgpt-e2e-restarted', version: '1.0' } });

      // Retrieve persisted result after restart
      const afterRestart = await client.call('jobs.get_result', { project: '1st_tour', jobId }, SESSION_A);
      assert.equal(afterRestart.isError, false, afterRestart.text);
      assert.ok(afterRestart.structured.streams[0].content.includes('restart-persist-marker'));
      return { jobId, concurrentPollConsistent: true, persistedAfterRestart: true };
    });

    // 12. Non-destructive verification against real existing job cf17880e-2de5-4774-b6ee-d8da18852ac3
    await check('existing_job.cf17880e_non_destructive_verification', async () => {
      const targetJobId = 'cf17880e-2de5-4774-b6ee-d8da18852ac3';
      const liveState = path.join(process.env.LOCALAPPDATA || '', 'ChatHandControlPlane');
      const liveJobFile = path.join(liveState, 'jobs', '1st_tour', `${targetJobId}.json`);
      const liveResultFile = path.join(liveState, 'results', '1st_tour', `${targetJobId}.json`);
      const liveArtifactDir = path.join(liveState, 'artifacts', '1st_tour', targetJobId);
      if (!fs.existsSync(liveJobFile) || !fs.existsSync(liveResultFile)) {
        return { skipped: true, reason: 'live job record not present on this host' };
      }

      // Clone ONLY this job/result/artifacts into an isolated temp state directory (never mutate live state!)
      const cloneState = path.join(ROOT, 'clone-state');
      fs.mkdirSync(path.join(cloneState, 'jobs', '1st_tour'), { recursive: true });
      fs.mkdirSync(path.join(cloneState, 'results', '1st_tour'), { recursive: true });
      fs.copyFileSync(liveJobFile, path.join(cloneState, 'jobs', '1st_tour', `${targetJobId}.json`));
      fs.copyFileSync(liveResultFile, path.join(cloneState, 'results', '1st_tour', `${targetJobId}.json`));
      if (fs.existsSync(liveArtifactDir)) {
        copyDirSync(liveArtifactDir, path.join(cloneState, 'artifacts', '1st_tour', targetJobId));
      }

      const rawJob = JSON.parse(fs.readFileSync(liveJobFile, 'utf8'));
      const ownerMeta = { 'openai/session': rawJob.hostSessionId };

      const cloneClient = startClient({ stateDir: cloneState });
      try {
        await cloneClient.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cf17880e-probe', version: '1.0' } });

        // Discover via jobs.list under 1st_tour (project scope + agentId=claude_code)
        const listTour = await cloneClient.call('jobs.list', { project: '1st_tour', scope: 'project', agentId: 'claude_code' }, ownerMeta);
        assert.equal(listTour.isError, false, listTour.text);
        const found = listTour.structured.jobs.find((j) => j.jobId === targetJobId);
        assert.ok(found, 'Existing job cf17880e must be discoverable in 1st_tour');
        assert.equal(found.resultAvailable, true);

        // Must NOT be visible under eims!
        const listEims = await cloneClient.call('jobs.list', { project: 'eims', scope: 'project' }, ownerMeta);
        assert.equal(listEims.structured.jobs.some((j) => j.jobId === targetJobId), false);
        const crossProj = await cloneClient.call('jobs.get_result', { project: 'eims', jobId: targetJobId }, ownerMeta);
        assert.equal(crossProj.isError, true);
        assert.equal(crossProj.structured.code, 'JOB_NOT_FOUND');

        // Unread ack must be rejected before retrieval (assuming live record has retrievedAt === null)
        if (!rawJob.result?.retrievedAt) {
          const unreadAck = await cloneClient.call('jobs.ack_result', { project: '1st_tour', jobId: targetJobId }, ownerMeta);
          assert.equal(unreadAck.isError, true);
          assert.equal(unreadAck.structured.code, 'RESULT_NOT_RETRIEVED');
        }

        // Retrieve full result as owning session
        const fetched = await cloneClient.call('jobs.get_result', { project: '1st_tour', jobId: targetJobId, stream: 'both' }, ownerMeta);
        assert.equal(fetched.isError, false, fetched.text);
        assert.equal(fetched.structured.job.jobId, targetJobId);
        assert.equal(fetched.structured.job.projectId, '1st_tour');
        assert.equal(fetched.structured.resultAvailable, true);

        // Acknowledge after retrieval (only in isolated clone!)
        const acked = await cloneClient.call('jobs.ack_result', { project: '1st_tour', jobId: targetJobId }, ownerMeta);
        assert.equal(acked.isError, false, acked.text);
        assert.equal(acked.structured.status, 'acknowledged');

        return {
          jobId: targetJobId,
          projectId: fetched.structured.job.projectId,
          status: fetched.structured.job.status,
          error: fetched.structured.job.error,
          stdoutBytes: fetched.structured.artifacts.stdout?.bytes ?? null,
          stderrBytes: fetched.structured.artifacts.stderr?.bytes ?? null,
          eimsIsolationVerified: true,
          liveStateUntouched: true
        };
      } finally {
        await cloneClient.close();
      }
    });
  } finally {
    await client.close();
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const summary = {
    version: 'v6.0',
    observedUtc: new Date().toISOString(),
    stage: 'chatgpt-job-lifecycle-e2e',
    summary: { total: results.length, passed, failed },
    checks: results
  };
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log(`\n${passed} passed, ${failed} failed`);
  console.log(`Evidence: ${EVIDENCE}`);

  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
