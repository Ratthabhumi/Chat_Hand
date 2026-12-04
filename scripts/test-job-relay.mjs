// EIMS Auto Job Relay acceptance harness.
//
// Proves the relay behaviour that the orchestration harness does not cover:
// bounded wait, split streams, chunk integrity, session scope, retrieval and
// acknowledgement ledger, MCP-restart survival, interruption, and secret
// withholding. Uses the synthetic agent only; never touches the real EIMS
// workspace or any database.
//
// Usage: node scripts/test-job-relay.mjs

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
const EVIDENCE = path.join(REPO, 'evidence', 'v6-job-relay-acceptance.json');

const ROOT = path.join(os.tmpdir(), `chathand-relay-${randomUUID()}`);
const STATE = path.join(ROOT, 'state');
const PROFILES = path.join(ROOT, 'projects');
const WORK = path.join(ROOT, 'relay-work');
const SESSION_A = 'v1/relay-session-a';
const SESSION_B = 'v1/relay-session-b';

let ROUTING_FILE = null;
const results = [];
const clients = new Set();

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then((detail) => {
      results.push({ name, status: 'PASS', detail: detail ?? null });
      console.log(`PASS  ${name}`);
    })
    .catch((error) => {
      results.push({ name, status: 'FAIL', detail: String(error.message || error) });
      console.log(`FAIL  ${name}: ${error.message}`);
    });
}

function setup() {
  for (const dir of [WORK, STATE, PROFILES, path.join(WORK, 'work')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, 'work', 'note.txt'), 'relay workspace\n', 'utf8');

  fs.writeFileSync(path.join(PROFILES, 'alpha.json'), JSON.stringify({
    id: 'alpha',
    displayName: 'alpha',
    enabled: true,
    workspace: WORK,
    testRoots: ['tests'],
    denyFileGlobs: ['.env', '.git', '.git/**'],
    allowFileGlobs: [],
    allowedCommands: [],
    allowedAgents: ['stub_ok', 'stub_mid', 'stub_sleep', 'stub_fail', 'stub_leak', 'stub_leak_ant', 'stub_leak_sleep', 'stub_stream', 'stub_big', 'stub_writer'],
    allowedRoles: ['read_only', 'writer']
  }));

  const node = process.execPath;
  const agent = (behavior, modes = ['read_only']) => {
    const mode = { args: [STUB, behavior, '{prompt}'], maxTimeoutSec: 120 };
    return {
      executable: node,
      versionArgs: ['--version'],
      versionPattern: 'v\\d+',
      modes: Object.fromEntries(modes.map((name) => [name, mode]))
    };
  };
  const registry = {
    agents: {
      stub_ok: agent('ok'),
      stub_mid: agent('sleep-1500'),
      stub_sleep: agent('sleep'),
      stub_fail: agent('fail'),
      stub_leak: agent('leak-secret'),
      stub_leak_ant: agent('leak-anthropic'),
      stub_leak_sleep: agent('leak-then-sleep'),
      stub_stream: agent('stderr-out'),
      stub_big: agent('big-output'),
      stub_writer: agent('ok', ['read_only', 'writer'])
    }
  };
// Synthetic agents must obey the same routing policy as real ones: pin an
  // allowlisted model and supply a manifest for this harness only.
  for (const agent of Object.values(registry.agents)) {
    for (const mode of Object.values(agent.modes || {})) {
      mode.args = [...mode.args, '--model', 'stub/model-ok'];
    }
  }
  const testRouting = {
    schemaVersion: 1,
    policyVersion: 'test.1',
    enforcement: { outputTokenCap: 'unsupported', maxOutputTokens: null },
    allowedModels: ['stub/model-ok'],
    agents: Object.fromEntries(Object.entries(registry.agents).map(([id, agent]) => [id,
      Object.fromEntries(Object.keys(agent.modes || {}).map((role) => [role,
        { model: 'stub/model-ok', modelSource: 'pinned', purpose: 'synthetic harness', timeoutSec: 60, fallbacks: [] }]))]))
  };
  ROUTING_FILE = path.join(ROOT, 'model-routing.json');
  fs.writeFileSync(ROUTING_FILE, JSON.stringify(testRouting, null, 2));
  const registryFile = path.join(ROOT, 'agents.json');
  fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2));
  return registryFile;
}

function baseEnv(registryFile) {
  return {
    ...process.env,
    CHATHAND_STATE_DIR: STATE,
    CHATHAND_PROJECTS_DIR: PROFILES,
    CHATHAND_AGENTS_FILE: registryFile,
      CHATHAND_ROUTING: ROUTING_FILE,
      CHATHAND_ROUTING_PREFLIGHT: path.join(ROOT, 'missing-routing.json'),
    CHATHAND_PROJECT: 'alpha',
    CHATHAND_POLICY: POLICY,
    // Fast interruption detection for the crash tests only. Production uses
    // policy.relay.heartbeatStaleMs (30 s).
    CHATHAND_RELAY_STALE_MS: '4000',
    CHATHAND_RELAY_MONITOR_MS: '250'
  };
}

function startClient(registryFile, sessionId) {
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: baseEnv(registryFile),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')));
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, 120000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const call = async (name, args = {}) => {
    const message = await rpc('tools/call', {
      name,
      arguments: args,
      _meta: { 'openai/session': sessionId, 'openai/request_id': `req-${randomUUID().slice(0, 8)}` }
    });
    if (message.error) return { rpcError: message.error };
    const result = message.result || {};
    return {
      isError: result.isError === true,
      structured: result.structuredContent || {},
      text: (result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n')
    };
  };

  const client = {
    child,
    rpc,
    call,
    stderr,
    async stop() {
      try { child.stdin.end(); } catch { /* noop */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
      try { child.kill(); } catch { /* noop */ }
      clients.delete(client);
    }
  };
  clients.add(client);
  return client;
}

const approve = (id) => {
  const run = spawnSync(process.execPath, [APPROVE, id, '--approve'], {
    env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: POLICY },
    encoding: 'utf8'
  });
  assert.equal(run.status, 0, run.stderr);
};

async function runJob(client, agentId, { prompt = 'relay task', role = 'read_only', scope, timeoutSec, taskTitle } = {}) {
  const args = { project: 'alpha', agentId, role, prompt, cwd: 'work' };
  if (scope) args.scope = scope;
  if (timeoutSec) args.timeoutSec = timeoutSec;
  if (taskTitle) args.taskTitle = taskTitle;
  const request = await client.call('agent.run', args);
  assert.equal(request.structured.status, 'approval_required', request.text);
  approve(request.structured.approvalId);
  const started = await client.call('agent.run', { ...args, approval_id: request.structured.approvalId });
  assert.equal(started.isError, false, started.text);
  return started.structured.jobId;
}

const readJob = (jobId) => JSON.parse(fs.readFileSync(path.join(STATE, 'jobs', 'alpha', `${jobId}.json`), 'utf8'));

function killPid(pid) {
  if (!pid) return;
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}

async function main() {
  const registryFile = setup();
  let client = startClient(registryFile, SESSION_A);
  await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'relay', version: '1' } });

  let midJob = null;
  let sleepJob = null;

  try {
    await check('relay.surface_has_result_tools', async () => {
      const list = await client.rpc('tools/list', {});
      const names = list.result.tools.map((tool) => tool.name);
      for (const tool of ['jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result']) {
        assert.ok(names.includes(tool), tool);
      }
      return { count: names.length };
    });

    await check('relay.task_title_rejected_before_approval', async () => {
      const base = { project: 'alpha', agentId: 'stub_mid', role: 'read_only', prompt: 'relay task', cwd: 'work' };
      for (const taskTitle of ['x'.repeat(121), 'bad\u202Etitle', 'sk-ant-1234567890abcdef', 'bad\u0007title', 123]) {
        const res = await client.call('agent.run', { ...base, taskTitle });
        assert.equal(res.isError, true, `title ${JSON.stringify(taskTitle).slice(0, 20)} must be rejected`);
        assert.equal(res.structured.code, 'TASK_TITLE_REJECTED');
      }
      return { rejected: 3 };
    });

    await check('relay.task_title_is_bound_to_approval', async () => {
      const base = { project: 'alpha', agentId: 'stub_mid', role: 'read_only', prompt: 'relay task', cwd: 'work' };
      const request = await client.call('agent.run', { ...base, taskTitle: 'Bound title' });
      assert.equal(request.structured.status, 'approval_required', request.text);
      approve(request.structured.approvalId);
      const swapped = await client.call('agent.run', { ...base, taskTitle: 'Different title', approval_id: request.structured.approvalId });
      assert.equal(swapped.isError, true);
      assert.equal(swapped.structured.code, 'APPROVAL_PAYLOAD_MISMATCH');
      const started = await client.call('agent.run', { ...base, taskTitle: 'Bound title', approval_id: request.structured.approvalId });
      assert.equal(started.isError, false, started.text);
      assert.equal(started.structured.taskTitle, 'Bound title');
      return { jobId: started.structured.jobId };
    });

    await check('relay.task_title_and_monitor_metadata', async () => {
      const jobId = await runJob(client, 'stub_mid', { taskTitle: 'Relay inspection' });
      const record = readJob(jobId);
      assert.equal(record.taskTitle, 'Relay inspection');
      const meta = JSON.parse(fs.readFileSync(path.join(STATE, 'artifacts', 'alpha', jobId, 'job.json'), 'utf8'));
      assert.equal(meta.jobId, jobId);
      assert.equal(meta.taskTitle, 'Relay inspection');
      assert.equal(meta.agentId, 'stub_mid');
      assert.ok(meta.agentDisplayName);
      assert.equal(meta.role, 'read_only');
      const waited = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000 });
      assert.equal(waited.structured.job.taskTitle, 'Relay inspection');
      assert.equal(waited.structured.job.agentId, 'stub_mid');
      assert.equal(waited.structured.next.ackTool, 'jobs.ack_result');
      const envelope = JSON.parse(fs.readFileSync(path.join(STATE, 'results', 'alpha', `${jobId}.json`), 'utf8'));
      assert.equal(envelope.taskTitle, 'Relay inspection');
      return { jobId, title: meta.taskTitle };
    });

    await check('relay.wait_returns_terminal_result', async () => {
      midJob = await runJob(client, 'stub_mid');
      const res = await client.call('jobs.wait', { project: 'alpha', jobId: midJob, waitMs: 20000 });
      assert.equal(res.isError, false, res.text);
      assert.equal(res.structured.status, 'ok');
      assert.equal(res.structured.job.status, 'completed');
      assert.equal(res.structured.job.lifecycle, 'result_available');
      assert.equal(res.structured.job.exitCode, 0);
      assert.match(res.structured.streams[0].content, /sleeping/);
      assert.match(res.structured.artifacts.stdout.sha256, /^[a-f0-9]{64}$/);
      return { status: res.structured.job.status, sha: res.structured.artifacts.stdout.sha256.slice(0, 12) };
    });

    await check('relay.wait_is_bounded', async () => {
      sleepJob = await runJob(client, 'stub_sleep', { timeoutSec: 120 });
      const started = Date.now();
      const res = await client.call('jobs.wait', { project: 'alpha', jobId: sleepJob, waitMs: 2000 });
      const elapsed = Date.now() - started;
      assert.equal(res.structured.status, 'still_running');
      assert.ok(elapsed < 8000, `wait returned after ${elapsed} ms`);
      assert.ok(res.structured.retryAfterMs > 0);
      return { elapsedMs: elapsed, status: res.structured.status };
    });

    await check('relay.stdout_stderr_separate', async () => {
      const jobId = await runJob(client, 'stub_stream');
      const res = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000, stream: 'both' });
      assert.equal(res.structured.job.status, 'completed');
      const byStream = Object.fromEntries(res.structured.streams.map((item) => [item.stream, item]));
      assert.match(byStream.stdout.content, /OUT-STREAM-MARKER/);
      assert.doesNotMatch(byStream.stdout.content, /ERR-STREAM-MARKER/);
      assert.match(byStream.stderr.content, /ERR-STREAM-MARKER/);
      assert.notEqual(byStream.stdout.sha256, byStream.stderr.sha256);
      return { stdoutSha: byStream.stdout.sha256.slice(0, 12), stderrSha: byStream.stderr.sha256.slice(0, 12) };
    });

    await check('relay.chunks_match_full_hash', async () => {
      const jobId = await runJob(client, 'stub_big');
      const first = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000, maxBytes: 4096 });
      assert.equal(first.structured.job.status, 'completed');
      const total = first.structured.artifacts.stdout.totalBytes;
      assert.ok(total > 4096, `expected a multi-chunk artifact, got ${total}`);
      let offset = 0;
      const parts = [];
      for (;;) {
        const chunk = await client.call('jobs.get_result', { project: 'alpha', jobId, stream: 'stdout', offsetBytes: offset, maxBytes: 4096 });
        assert.equal(chunk.isError, false, chunk.text);
        const stream = chunk.structured.streams[0];
        parts.push(Buffer.from(stream.content, 'utf8'));
        offset += stream.returnedBytes;
        if (stream.eof) break;
        assert.ok(parts.length < 50, 'chunk loop did not terminate');
      }
      const assembled = createHash('sha256').update(Buffer.concat(parts)).digest('hex');
      assert.equal(assembled, first.structured.artifacts.stdout.sha256);
      return { totalBytes: total, chunks: parts.length };
    });

    await check('relay.retrieval_is_recorded', async () => {
      const res = await client.call('jobs.get_result', { project: 'alpha', jobId: midJob });
      assert.equal(res.isError, false, res.text);
      assert.ok(res.structured.delivery.retrievedAt, 'retrievedAt must be set');
      assert.ok(res.structured.delivery.attempts >= 1);
      assert.equal(res.structured.delivery.acknowledgedAt, null, 'retrieval must not imply acknowledgement');
      return { attempts: res.structured.delivery.attempts };
    });

    await check('relay.wait_fails_closed_without_result', async () => {
      const jobId = await runJob(client, 'stub_mid');
      const waited = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000 });
      assert.equal(waited.structured.job.status, 'completed', waited.text);
      fs.rmSync(path.join(STATE, 'results', 'alpha', `${jobId}.json`), { force: true });
      const missing = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 1000 });
      assert.equal(missing.isError, true, 'a terminal agent job with no envelope must not look successful');
      assert.equal(missing.structured.code, 'RESULT_NOT_AVAILABLE');
      return { code: missing.structured.code };
    });

    await check('relay.pending_results_are_discoverable', async () => {
      const pending = await client.call('jobs.list', { project: 'alpha', unacknowledged: true });
      assert.equal(pending.isError, false, pending.text);
      assert.ok(pending.structured.jobs.some((job) => job.jobId === midJob), 'retrieved but unacknowledged result must be listed');
      assert.ok(pending.structured.pendingResults >= 1, 'pendingResults counter');
      const retrieved = await client.call('jobs.list', { project: 'alpha', resultState: 'retrieved' });
      assert.ok(retrieved.structured.jobs.some((job) => job.jobId === midJob));
      return { pendingResults: pending.structured.pendingResults };
    });

    await check('relay.ack_is_idempotent', async () => {
      const first = await client.call('jobs.ack_result', { project: 'alpha', jobId: midJob, note: 'seen' });
      assert.equal(first.isError, false, first.text);
      assert.equal(first.structured.status, 'acknowledged');
      const second = await client.call('jobs.ack_result', { project: 'alpha', jobId: midJob });
      assert.equal(second.structured.acknowledgedAt, first.structured.acknowledgedAt);
      assert.equal(second.structured.job.lifecycle, 'acknowledged');
      return { acknowledgedAt: first.structured.acknowledgedAt };
    });

    await check('relay.ack_clears_unacknowledged', async () => {
      const pending = await client.call('jobs.list', { project: 'alpha', unacknowledged: true });
      assert.equal(pending.structured.jobs.some((job) => job.jobId === midJob), false);
      const acked = await client.call('jobs.list', { project: 'alpha', resultState: 'acknowledged' });
      assert.ok(acked.structured.jobs.some((job) => job.jobId === midJob));
      return { pendingResults: pending.structured.pendingResults };
    });

    await check('relay.session_scope_denied', async () => {
      const other = startClient(registryFile, SESSION_B);
      await other.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'relay-b', version: '1' } });
      const res = await other.call('jobs.get_result', { project: 'alpha', jobId: midJob });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'SESSION_SCOPE_DENIED');
      const list = await other.call('jobs.list', { project: 'alpha' });
      assert.equal(list.structured.count, 0, 'session scope must hide other sessions');
      const wide = await other.call('jobs.list', { project: 'alpha', scope: 'project' });
      assert.ok(wide.structured.count >= 1, 'project scope lists metadata');
      await other.stop();
      return res.structured.code;
    });

    await check('relay.cross_session_requires_local_approval', async () => {
      const other = startClient(registryFile, SESSION_B);
      await other.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'relay-b2', version: '1' } });
      const request = await other.call('jobs.get_result', { project: 'alpha', jobId: midJob, cross_session: true });
      assert.equal(request.structured.status, 'approval_required', request.text);
      approve(request.structured.approvalId);
      const allowed = await other.call('jobs.get_result', {
        project: 'alpha', jobId: midJob, cross_session: true, approval_id: request.structured.approvalId
      });
      assert.equal(allowed.isError, false, allowed.text);
      assert.equal(allowed.structured.job.jobId, midJob);
      await other.stop();
      return 'approved once';
    });

    await check('relay.agent_crash_failed', async () => {
      const jobId = await runJob(client, 'stub_fail');
      const res = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000 });
      assert.equal(res.structured.job.status, 'failed');
      assert.equal(res.structured.job.exitCode, 3);
      assert.match(res.structured.streams[0].content + res.structured.artifacts.stderr.sha256, /./);
      return { status: res.structured.job.status, exitCode: res.structured.job.exitCode };
    });

    await check('relay.sensitive_output_withheld', async () => {
      const jobId = await runJob(client, 'stub_leak');
      const wait = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000 });
      assert.equal(wait.structured.job.status, 'failed');
      assert.equal(wait.structured.job.sensitiveOutput, true);
      assert.equal(wait.structured.artifacts.withheld, true);
      assert.equal(wait.structured.streams.length, 0, 'withheld result must not inline content');
      const artifact = await client.call('workspace.get_artifact', { project: 'alpha', jobId });
      assert.equal(artifact.isError, true);
      assert.equal(artifact.structured.code, 'ARTIFACT_WITHHELD_SENSITIVE');
      return { status: wait.structured.job.status };
    });

    await check('relay.audit_has_no_secret', async () => {
      const dir = path.join(STATE, 'audit');
      const files = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
      const records = files.flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean));
      const secret = records.find((line) => /sk-[A-Za-z0-9]{20,}/.test(line));
      assert.equal(secret, undefined);
      const events = new Set(records.map((line) => JSON.parse(line).event));
      for (const required of ['agent.started', 'agent.finished', 'job.finalized', 'result.retrieved', 'result.acknowledged', 'session.denied']) {
        assert.ok(events.has(required), `missing ${required}`);
      }
      return { records: records.length };
    });

    await check('relay.mcp_restart_survives', async () => {
      const jobId = await runJob(client, 'stub_mid');
      const before = readJob(jobId);
      assert.equal(before.status, 'running');
      const runnerPid = before.runnerPid;
      await client.stop();
      // The agent must still be alive after the MCP server is gone.
      await new Promise((resolve) => setTimeout(resolve, 500));
      let alive = true;
      try { process.kill(runnerPid, 0); } catch { alive = false; }
      assert.equal(alive, true, 'runner must survive the MCP server');
      client = startClient(registryFile, SESSION_A);
      await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'relay-restart', version: '1' } });
      const res = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 20000 });
      assert.equal(res.structured.job.status, 'completed', res.text);
      assert.equal(res.structured.job.exitCode, 0);
      return { runnerPid, statusAfterRestart: res.structured.job.status };
    });

    await check('relay.duplicate_completion_idempotent', async () => {
      const first = await client.call('jobs.get_result', { project: 'alpha', jobId: midJob });
      const firstId = first.structured.resultId;
      await client.stop();
      client = startClient(registryFile, SESSION_A);
      await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'relay-restart-2', version: '1' } });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const second = await client.call('jobs.get_result', { project: 'alpha', jobId: midJob });
      assert.equal(second.structured.resultId, firstId, 'a retried finalize must not mint a new result');
      const job = readJob(midJob);
      assert.equal(job.status, 'completed');
      const auditDir = path.join(STATE, 'audit');
      const finished = fs.readdirSync(auditDir).filter((name) => name.endsWith('.jsonl'))
        .flatMap((name) => fs.readFileSync(path.join(auditDir, name), 'utf8').split('\n').filter(Boolean))
        .map((line) => JSON.parse(line))
        .filter((record) => record.event === 'agent.finished' && record.jobId === midJob);
      assert.equal(finished.length, 1, 'exactly one finish event per job');
      const exit = JSON.parse(fs.readFileSync(path.join(STATE, 'artifacts', 'alpha', midJob, 'exit.json'), 'utf8'));
      assert.equal(exit.status, 'completed', 'runner exit.json carries a terminal status for the monitor');
      return { resultId: firstId.slice(0, 8), finishEvents: finished.length, exitStatus: exit.status };
    });

    await check('relay.runner_crash_interrupted', async () => {
      const jobId = await runJob(client, 'stub_sleep', { timeoutSec: 120 });
      const job = readJob(jobId);
      killPid(job.runnerPid);
      const res = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000 });
      assert.equal(res.structured.job.status, 'interrupted', res.text);
      assert.notEqual(res.structured.job.status, 'completed');
      return { status: res.structured.job.status, error: res.structured.job.error };
    });

    await check('relay.missing_exit_interrupted', async () => {
      const jobId = await runJob(client, 'stub_sleep', { timeoutSec: 120 });
      const job = readJob(jobId);
      killPid(job.runnerPid);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const exitFile = path.join(STATE, 'artifacts', 'alpha', jobId, 'exit.json');
      try { fs.rmSync(exitFile, { force: true }); } catch { /* noop */ }
      const res = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 20000 });
      assert.equal(res.structured.job.status, 'interrupted', res.text);
      const result = await client.call('jobs.get_result', { project: 'alpha', jobId });
      assert.equal(result.isError, false, 'partial evidence must still be retrievable');
      return { status: res.structured.job.status, hasResult: Boolean(result.structured.resultId) };
    });

    await check('relay.sensitive_anthropic_key_withheld', async () => {
      const jobId = await runJob(client, 'stub_leak_ant');
      const wait = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000 });
      assert.equal(wait.structured.job.status, 'failed', wait.text);
      assert.equal(wait.structured.artifacts.withheld, true);
      return { status: wait.structured.job.status };
    });

    await check('relay.detector_covers_pattern_families', async () => {
      const { detectSensitive } = await import('../gateway/lib/job-store.mjs');
      const samples = {
        openai: `key=sk-${'A'.repeat(24)}`,
        anthropic: `key=sk-ant-api03-${'B'.repeat(24)}`,
        github: 'token=ghp_' + 'C'.repeat(24),
        githubFine: 'token=github_pat_' + 'D'.repeat(24),
        aws: 'AKIA' + 'E'.repeat(16),
        slack: 'xoxb-' + '1'.repeat(12),
        google: 'AIza' + 'F'.repeat(35),
        bearer: `Authorization: Bearer ${'G'.repeat(24)}`,
        jwt: `eyJ${'h'.repeat(20)}.${'p'.repeat(20)}.${'s'.repeat(20)}`,
        stripe: `key=sk_live_${'Z'.repeat(24)}`,
        pem: '-----BEGIN RSA PRIVATE KEY-----'
      };
      for (const [name, sample] of Object.entries(samples)) {
        assert.ok(detectSensitive(sample), `pattern family not detected: ${name}`);
      }
      assert.equal(detectSensitive('an ordinary log line about nothing'), null);
      return { families: Object.keys(samples).length };
    });

    await check('relay.forged_exit_ignored', async () => {
      const jobId = await runJob(client, 'stub_sleep', { timeoutSec: 120 });
      const job = readJob(jobId);
      assert.ok(job.runTokenHash, 'the record must keep the token hash');
      assert.equal(job.runToken, undefined, 'the raw run token must never be persisted on the job');
      const forged = path.join(STATE, 'artifacts', 'alpha', jobId, 'exit.json');
      fs.writeFileSync(forged, JSON.stringify({
        jobId,
        projectId: 'alpha',
        runToken: 'forged-token',
        exitCode: 0,
        timedOut: false,
        truncated: false,
        endedAt: new Date().toISOString()
      }), 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const afterForge = readJob(jobId);
      assert.equal(afterForge.status, 'running', 'a forged exit document must not finalize the job');
      await client.call('agent.cancel', { project: 'alpha', jobId });
      const settled = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000 });
      assert.equal(settled.structured.job.status, 'cancelled', settled.text);
      return { statusAfterForge: afterForge.status, settled: settled.structured.job.status };
    });

    await check('relay.detector_ignores_kebab_words', async () => {
      const { detectSensitive } = await import('../gateway/lib/job-store.mjs');
      for (const word of ['risk-management-and-compliance', 'disk-usage-monitoring-service', 'task-management']) {
        assert.equal(detectSensitive(word), null, `false positive on ${word}`);
      }
      return 'no false positive on ordinary kebab-case words';
    });

    await check('relay.token_not_on_disk', async () => {
      const jobId = await runJob(client, 'stub_sleep', { timeoutSec: 120 });
      const job = readJob(jobId);
      assert.ok(job.runTokenHash, 'job record keeps the hash');
      assert.equal(job.runToken, undefined, 'job record must not keep the raw token');
      const runnerFile = path.join(STATE, 'artifacts', 'alpha', jobId, 'runner.json');
      let runnerText = null;
      for (let attempt = 0; attempt < 30 && runnerText === null; attempt += 1) {
        try { runnerText = fs.readFileSync(runnerFile, 'utf8'); } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
      }
      assert.ok(runnerText, 'runner.json must appear');
      const runner = JSON.parse(runnerText);
      assert.equal(runner.runToken, undefined, 'runner.json must not keep the raw token');
      assert.ok(runner.runTokenHash, 'runner.json keeps the hash');
      await client.call('agent.cancel', { project: 'alpha', jobId });
      await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 15000 });
      return 'raw token exists only in the runner stdin spec';
    });

    await check('relay.interrupted_sensitive_withheld', async () => {
      const jobId = await runJob(client, 'stub_leak_sleep', { timeoutSec: 120 });
      const job = readJob(jobId);
      const stdoutPath = path.join(STATE, 'artifacts', 'alpha', jobId, 'stdout.log');
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (fs.existsSync(stdoutPath) && fs.statSync(stdoutPath).size > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      killPid(job.runnerPid);
      const res = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 20000 });
      assert.equal(res.structured.job.status, 'interrupted', res.text);
      assert.equal(res.structured.job.sensitiveOutput, true, 'interrupt must scan the partial artifact');
      assert.equal(res.structured.artifacts.withheld, true, 'interrupted sensitive output must be withheld');
      return { status: res.structured.job.status, withheld: true };
    });

    await check('relay.late_exit_reconciles_interruption', async () => {
      const jobId = await runJob(client, 'stub_sleep', { timeoutSec: 120 });
      const job = readJob(jobId);
      killPid(job.runnerPid);
      const interrupted = await client.call('jobs.wait', { project: 'alpha', jobId, waitMs: 20000 });
      assert.equal(interrupted.structured.job.status, 'interrupted', interrupted.text);
      const current = readJob(jobId);
      // A late exit document proves the process really finished after all.
      fs.writeFileSync(path.join(STATE, 'artifacts', 'alpha', jobId, 'exit.json'), JSON.stringify({
        jobId,
        projectId: 'alpha',
        runTokenHash: current.runTokenHash,
        exitCode: 0,
        timedOut: false,
        truncated: false,
        endedAt: new Date().toISOString()
      }), 'utf8');
      let reconciled = null;
      for (let attempt = 0; attempt < 30 && !reconciled; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const record = readJob(jobId);
        if (record.status === 'completed') reconciled = record;
      }
      assert.ok(reconciled, 'a late identity-matching exit must reconcile the interruption');
      assert.ok(reconciled.reconciledAt, 'reconciliation must be recorded');
      return { status: reconciled.status, reconciledAt: reconciled.reconciledAt };
    });

    await check('relay.broker_reports_monitor', async () => {
      const res = await client.call('dwb_broker_status');
      assert.equal(res.isError, false);
      assert.ok(res.structured.relay, 'relay status must be exposed');
      assert.ok(res.structured.relay.monitor.running === true);
      assert.equal(res.structured.relay.waitMaxMs <= 45000, true);
      return { monitor: res.structured.relay.monitor, waitMaxMs: res.structured.relay.waitMaxMs };
    });

    await check('relay.no_duplicate_result_files', async () => {
      const dir = path.join(STATE, 'results', 'alpha');
      const names = fs.readdirSync(dir);
      const unique = new Set(names.map((name) => name.replace(/\.tmp.*$/, '')));
      assert.equal(unique.size, names.length);
      return { resultFiles: names.length };
    });
  } finally {
    for (const active of [...clients]) await active.stop();
    const passed = results.filter((item) => item.status === 'PASS').length;
    const failed = results.filter((item) => item.status === 'FAIL').length;
    const evidence = {
      version: 'v6',
      observedUtc: new Date().toISOString(),
      stage: 'auto-job-relay-acceptance',
      environment: { platform: process.platform, node: process.version, syntheticAgent: true },
      summary: { total: results.length, passed, failed },
      checks: results
    };
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* noop */ }
    console.log(`\n${passed} passed, ${failed} failed`);
    console.log(`Evidence: ${EVIDENCE}`);
    if (failed > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('Harness crashed:', error);
  process.exitCode = 1;
});
