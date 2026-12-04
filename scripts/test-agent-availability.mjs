// Deterministic agent availability + real gateway acceptance.
//
// Unit coverage uses small Node probe scripts (no real agent, no network).
// Integration coverage uses the real control plane, a temp project/registry, and
// a mutable probe flag to prove:
//   - broker status and agent.list share one snapshot with cache metadata;
//   - a live availability failure rejects agent.run without consuming approval;
//   - the same approved approval starts exactly one job once available again.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { verifyAgent, listAgents, AGENT_CACHE_MS } from '../gateway/lib/agents.mjs';
import { snapshotWorkspace } from '../gateway/lib/scope.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const APPROVE = path.join(REPO, 'gateway', 'approve.mjs');
const STUB = path.join(REPO, 'gateway', 'test-fixtures', 'stub-agent.mjs');
const EVIDENCE = path.join(REPO, 'evidence', 'agent-availability-acceptance.json');

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}

async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeProbe(root) {
  const script = path.join(root, 'probe.cjs');
  fs.writeFileSync(script, [
    "const fs = require('node:fs');",
    'const flag = process.argv[2];',
    "if (flag && fs.existsSync(flag)) { process.stderr.write('synthetic probe failure\\n'); process.exit(7); }",
    "process.stdout.write('1.2.3\\n');"
  ].join('\n'), 'utf8');
  return script;
}

function probeAgent(root, overrides = {}) {
  const script = path.join(root, 'probe.cjs');
  return {
    displayName: 'Probe Agent',
    executable: process.execPath,
    versionArgs: [script, path.join(root, 'fail.flag')],
    versionPattern: '\\d+\\.\\d+\\.\\d+',
    modes: {
      read_only: {
        args: [STUB, 'ok', '{prompt}', '--model', 'stub/model-ok'],
        maxTimeoutSec: 60
      }
    },
    ...overrides
  };
}

function unitTests() {
  const root = tempRoot('agent-probe-');
  writeProbe(root);
  const flag = path.join(root, 'fail.flag');

  check('probe.available_success', () => {
    const result = verifyAgent('probe', probeAgent(root), { force: true });
    assert.equal(result.available, true);
    assert.equal(result.status, 'available');
    assert.match(result.version, /1\.2\.3/);
    assert.equal(result.probe.exitCode, 0);
    assert.equal(result.probe.cached, false);
    assert.ok(result.probe.checkedAt);
  });

  check('probe.cache_shared_snapshot', () => {
    const agent = probeAgent(root);
    const t0 = Date.now();
    const first = verifyAgent('cache-probe', agent, { force: true, now: t0 });
    const second = verifyAgent('cache-probe', agent, { now: t0 + 1000 });
    assert.equal(second.available, true);
    assert.equal(second.probe.cached, true);
    assert.equal(second.probe.checkedAt, first.probe.checkedAt);
    assert.equal(second.probe.cacheAgeMs, 1000);
    // Past the TTL the entry must be re-probed, not served stale.
    const fresh = verifyAgent('cache-probe', agent, { now: t0 + 6000 });
    assert.equal(fresh.probe.cached, false);
    assert.notEqual(fresh.probe.checkedAt, first.probe.checkedAt);
  });

  check('probe.nonzero_exit_is_actionable', () => {
    fs.writeFileSync(flag, 'fail');
    try {
      const result = verifyAgent('fail-probe', probeAgent(root), { force: true });
      assert.equal(result.available, false);
      assert.equal(result.status, 'nonzero_exit');
      assert.equal(result.reason, 'VERSION_PROBE_EXIT_7');
      assert.equal(result.probe.exitCode, 7);
    } finally {
      fs.rmSync(flag, { force: true });
    }
  });

  check('probe.missing_and_not_file_are_distinct', () => {
    const missing = verifyAgent('missing', probeAgent(root, { executable: path.join(root, 'missing.exe') }), { force: true });
    assert.equal(missing.status, 'not_found');
    assert.equal(missing.reason, 'EXECUTABLE_NOT_FOUND');
    const directory = verifyAgent('dir', probeAgent(root, { executable: root }), { force: true });
    assert.equal(directory.status, 'not_file');
    assert.equal(directory.reason, 'EXECUTABLE_NOT_FILE');
  });

  check('probe.spawn_error_is_not_null_reason', () => {
    const bad = path.join(root, 'not-an-executable.txt');
    fs.writeFileSync(bad, 'not executable\n', 'utf8');
    const result = verifyAgent('spawn-error', probeAgent(root, { executable: bad }), { force: true });
    assert.equal(result.available, false);
    assert.equal(result.status, 'spawn_error');
    assert.match(result.reason, /^VERSION_PROBE_SPAWN_ERROR:/);
    assert.ok(result.probe.errorCode);
  });

  check('probe.timeout_is_distinct', () => {
    const result = verifyAgent('timeout', probeAgent(root, {
      versionArgs: ['-e', 'setTimeout(() => {}, 10000)'],
      executable: process.execPath
    }), { force: true, timeoutMs: 150 });
    assert.equal(result.available, false);
    assert.equal(result.status, 'timeout');
    assert.equal(result.reason, 'VERSION_PROBE_TIMEOUT');
    assert.equal(result.probe.timedOut, true);
  });

  check('probe.malformed_and_empty_version', () => {
    const malformed = verifyAgent('malformed', probeAgent(root, {
      versionArgs: ['-e', 'console.log("not-a-version")']
    }), { force: true });
    assert.equal(malformed.status, 'malformed_version');
    assert.equal(malformed.reason, 'VERSION_PATTERN_MISMATCH');
    assert.ok(malformed.probe.outputSample);

    const empty = verifyAgent('empty', probeAgent(root, {
      versionArgs: ['-e', '']
    }), { force: true });
    assert.equal(empty.status, 'malformed_version');
    assert.equal(empty.reason, 'VERSION_OUTPUT_EMPTY');
  });

  check('probe.stderr_version_is_accepted', () => {
    const result = verifyAgent('stderr', probeAgent(root, {
      versionArgs: ['-e', 'console.error("1.2.3")']
    }), { force: true });
    assert.equal(result.available, true);
    assert.equal(result.probe.exitCode, 0);
  });

  check('probe.path_with_spaces', () => {
    const spaced = path.join(root, 'dir with spaces');
    fs.mkdirSync(spaced, { recursive: true });
    const script = writeProbe(spaced);
    const result = verifyAgent('spaced', probeAgent(root, {
      versionArgs: [script, path.join(spaced, 'fail.flag')]
    }), { force: true });
    assert.equal(result.available, true);
  });

  check('probe.env_allowlist_is_consistent', () => {
    const env = Object.fromEntries(['SystemRoot', 'PATH', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]));
    const result = verifyAgent('env', probeAgent(root), { force: true, env });
    assert.equal(result.available, true);
  });

  check('probe.invalid_pattern_fails_closed', () => {
    const result = verifyAgent('bad-pattern', probeAgent(root, { versionPattern: '(' }), { force: true });
    assert.equal(result.available, false);
    assert.equal(result.status, 'malformed_version');
    assert.equal(result.reason, 'VERSION_PATTERN_INVALID');
  });

  check('probe.non_string_executable_is_config_error', () => {
    const result = verifyAgent('bad-type', probeAgent(root, { executable: 123 }), { force: true });
    assert.equal(result.available, false);
    assert.equal(result.status, 'unconfigured');
    assert.equal(result.reason, 'EXECUTABLE_INVALID_TYPE');
  });

  check('probe.clock_rollback_does_not_serve_stale', () => {
    const agent = probeAgent(root);
    const first = verifyAgent('rollback', agent, { force: true, now: 100000 });
    assert.equal(first.available, true);
    const second = verifyAgent('rollback', agent, { now: 99000 });
    assert.equal(second.probe.cached, false);
  });

  check('probe.slow_probe_is_not_born_stale', () => {
    const slow = path.join(root, 'slow.cjs');
    fs.writeFileSync(slow, "setTimeout(() => { process.stdout.write('1.2.3\\n'); }, 300);\n", 'utf8');
    const agent = probeAgent(root, { versionArgs: [slow], versionPattern: '\\d+\\.\\d+\\.\\d+' });
    const first = verifyAgent('slow-probe', agent, { force: true, cacheTtlMs: 100, timeoutMs: 5000 });
    assert.equal(first.available, true);
    assert.ok(first.probe.durationMs >= 250, `probe too fast to prove the case: ${first.probe.durationMs} ms`);
    // The probe itself outlived the 100 ms TTL. With completion-time stamping
    // the next read is still a cache hit; start-time stamping would re-probe.
    const second = verifyAgent('slow-probe', agent, { cacheTtlMs: 100 });
    assert.equal(second.probe.cached, true);
  });

  check('probe.cache_key_includes_executable', () => {
    const first = verifyAgent('reload', probeAgent(root), { force: true });
    assert.equal(first.available, true);
    const second = verifyAgent('reload', probeAgent(root, { executable: path.join(root, 'missing.exe') }));
    assert.equal(second.available, false);
    assert.equal(second.status, 'not_found');
  });

  check('snapshot.policy_skip_is_applied', () => {
    const ws = path.join(root, 'ws');
    for (const dir of ['src', 'venv', 'node_modules', 'dist', 'build', '.pytest_cache', '.git/objects', '.git/hooks']) {
      fs.mkdirSync(path.join(ws, dir), { recursive: true });
      fs.writeFileSync(path.join(ws, dir, 'file.js'), 'x', 'utf8');
    }
    fs.writeFileSync(path.join(ws, '.git', 'config'), '[core]', 'utf8');
    const policy = JSON.parse(fs.readFileSync(path.join(REPO, 'gateway', 'policy.json'), 'utf8'));
    const policySkip = new Set(policy.skipDirectoryNames || []);
    for (const name of ['venv', 'node_modules', 'dist', 'build', '.pytest_cache', '.git']) {
      assert.ok(policySkip.has(name), `policy must skip ${name}`);
    }
    // `.git` stays out of the snapshot skip set so config/hooks writes are seen.
    const skip = new Set([...policySkip].filter((name) => name !== '.git'));
    const result = snapshotWorkspace({ workspace: ws }, { skipDirs: skip });
    assert.equal(result.manifest.has('src/file.js'), true);
    assert.equal(result.manifest.has('.git/config'), true);
    assert.equal(result.manifest.has('.git/hooks/file.js'), false);
    assert.equal(result.manifest.has('.git/objects/file.js'), false);
    for (const name of ['venv', 'node_modules', 'dist', 'build', '.pytest_cache']) {
      assert.equal(result.manifest.has(`${name}/file.js`), false, `${name} must be excluded`);
    }
  });

  check('listAgents.shapes_are_consistent', () => {
    const agents = { ok: probeAgent(root), missing: probeAgent(root, { executable: path.join(root, 'nope.exe') }) };
    const first = listAgents(agents, { force: true });
    const second = listAgents(agents);
    const byId = Object.fromEntries(second.map((item) => [item.agentId, item]));
    assert.equal(byId.ok.available, true);
    assert.equal(byId.ok.probe.cached, true);
    assert.equal(byId.missing.available, false);
    assert.equal(byId.missing.probe.cached, true);
    assert.equal(byId.ok.probe.checkedAt, first.find((item) => item.agentId === 'ok').probe.checkedAt);
  });
}

// --- integration -----------------------------------------------------------

function startClient(env) {
  const child = spawn(process.execPath, [CONTROL_PLANE], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`rpc timeout ${method}`)), 60000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (name, args = {}) => {
    const message = await rpc('tools/call', { name, arguments: args, _meta: { 'openai/session': 'v1/agent-availability' } });
    if (message.error) throw new Error(message.error.message);
    return message.result.structuredContent || message.result;
  };
  return { child, rpc, call };
}

async function waitTerminal(client, jobId) {
  for (let index = 0; index < 120; index += 1) {
    const result = await client.call('workspace.job_status', { jobId, project: 'alpha' });
    if (!['queued', 'running', 'collecting'].includes(result.job.status)) return result.job;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('job did not finish');
}

function countJobs(state, project = 'alpha') {
  const dir = path.join(state, 'jobs', project);
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).length;
}

function readAudit(state) {
  const dir = path.join(state, 'audit');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

async function integrationTests() {
  const root = tempRoot('agent-availability-gw-');
  const state = path.join(root, 'state');
  const profiles = path.join(root, 'projects');
  const work = path.join(root, 'work');
  for (const dir of [state, profiles, work]) fs.mkdirSync(dir, { recursive: true });
  const probeRoot = path.join(root, 'probe');
  fs.mkdirSync(probeRoot, { recursive: true });
  const probeScript = writeProbe(probeRoot);
  const flag = path.join(probeRoot, 'fail.flag');
  const health = path.join(root, 'health.url');
  fs.writeFileSync(health, 'http://127.0.0.1:9', 'utf8');

  const registry = {
    agents: {
      probe_agent: {
        displayName: 'Probe Agent',
        executable: process.execPath,
        versionArgs: [probeScript, flag],
        versionPattern: '\\d+\\.\\d+\\.\\d+',
        modes: {
          read_only: {
            args: [STUB, 'ok', '{prompt}', '--model', 'stub/model-ok'],
            maxTimeoutSec: 60
          }
        }
      }
    }
  };
  const agentsFile = path.join(root, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify(registry, null, 2), 'utf8');
  fs.writeFileSync(path.join(profiles, 'alpha.json'), JSON.stringify({
    id: 'alpha',
    displayName: 'Alpha',
    enabled: true,
    workspace: work,
    testRoots: ['tests'],
    denyFileGlobs: ['.env'],
    allowFileGlobs: [],
    allowedCommands: [],
    allowedAgents: ['probe_agent'],
    allowedRoles: ['read_only']
  }, null, 2), 'utf8');
  const routing = {
    schemaVersion: 1,
    policyVersion: 'agent-availability.test',
    enforcement: { outputTokenCap: 'unsupported', maxOutputTokens: null },
    allowedModels: ['stub/model-ok'],
    agents: {
      probe_agent: {
        read_only: { model: 'stub/model-ok', modelSource: 'pinned', purpose: 'probe', timeoutSec: 60, fallbacks: [] }
      }
    }
  };
  const routingFile = path.join(root, 'routing.json');
  fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2), 'utf8');
  const preflightFile = path.join(root, 'routing.verified.json');
  fs.writeFileSync(preflightFile, JSON.stringify({ policyVersion: 'agent-availability.test', passed: true, verifiedAt: new Date().toISOString(), liveSmoke: false }), 'utf8');

  const client = startClient({
    ...process.env,
    CHATHAND_STATE_DIR: state,
    CHATHAND_PROJECTS_DIR: profiles,
    CHATHAND_AGENTS_FILE: agentsFile,
    CHATHAND_ROUTING: routingFile,
    CHATHAND_ROUTING_PREFLIGHT: preflightFile,
    CHATHAND_TUNNEL_HEALTH_FILE: health,
    CHATHAND_MONITOR: '0',
    CHATHAND_PROJECT: 'alpha'
  });
  await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent-availability', version: '1' } });

  await checkAsync('broker.list.availability_consistent', async () => {
    const list = await client.call('agent.list');
    const broker = await client.call('dwb_broker_status');
    const listAgent = list.agents.find((entry) => entry.agentId === 'probe_agent');
    const brokerAgent = broker.agents.find((entry) => entry.agentId === 'probe_agent');
    assert.equal(listAgent.available, true);
    assert.equal(brokerAgent.available, true);
    assert.equal(listAgent.probe.checkedAt, brokerAgent.probe.checkedAt);
    assert.equal(brokerAgent.probe.cached, true);
    assert.equal(list.availability.source, 'shared-cache');
  });

  const args = { project: 'alpha', agentId: 'probe_agent', role: 'read_only', prompt: 'probe', cwd: '.' };
  let approvalId = null;
  let jobsBeforeDenial = null;
  await checkAsync('approval.availability_failure_does_not_consume', async () => {
    const request = await client.call('agent.run', args);
    assert.equal(request.status, 'approval_required');
    approvalId = request.approvalId;
    const approve = spawnSync(process.execPath, [APPROVE, approvalId, '--approve', '--state-dir', state], { encoding: 'utf8' });
    assert.equal(approve.status, 0, approve.stderr);
    jobsBeforeDenial = countJobs(state);
    fs.writeFileSync(flag, 'fail', 'utf8');
    try {
      const blocked = await client.call('agent.run', { ...args, approval_id: approvalId });
      assert.equal(blocked.status, 'denied');
      assert.equal(blocked.code, 'AGENT_UNAVAILABLE');
      assert.match(blocked.detail, /VERSION_PROBE_EXIT_7/);
      assert.match(blocked.detail, /nonzero_exit/);
      assert.match(blocked.detail, /live/);
      const record = JSON.parse(fs.readFileSync(path.join(state, 'approvals', `${approvalId}.json`), 'utf8'));
      assert.equal(record.status, 'approved');
      assert.equal(record.consumedAt, null);
      assert.equal(fs.existsSync(path.join(state, 'approvals', `${approvalId}.lock`)), false);
      // A denied availability preflight must not create a job or start a process.
      assert.equal(countJobs(state), jobsBeforeDenial);
      const events = readAudit(state);
      const unavailable = events.filter((entry) => entry.event === 'agent.unavailable' && entry.agentId === 'probe_agent');
      assert.equal(unavailable.length, 1);
      assert.equal(unavailable[0].reason, 'VERSION_PROBE_EXIT_7');
      assert.equal(unavailable[0].result, 'denied');
      assert.equal(events.filter((entry) => entry.event === 'agent.started').length, 0);
    } finally {
      fs.rmSync(flag, { force: true });
    }
  });

  await checkAsync('approval.once_available_starts_exactly_one_job', async () => {
    const jobsBefore = countJobs(state);
    const started = await client.call('agent.run', { ...args, approval_id: approvalId });
    assert.equal(started.status, 'started');
    assert.ok(started.jobId);
    assert.equal(started.approvalId, approvalId);
    assert.equal(countJobs(state), jobsBefore + 1);
    const jobRecord = JSON.parse(fs.readFileSync(path.join(state, 'jobs', 'alpha', `${started.jobId}.json`), 'utf8'));
    assert.equal(jobRecord.approvalId, approvalId);
    const job = await waitTerminal(client, started.jobId);
    assert.equal(job.status, 'completed');
    const record = JSON.parse(fs.readFileSync(path.join(state, 'approvals', `${approvalId}.json`), 'utf8'));
    assert.equal(record.status, 'consumed');
    assert.ok(record.consumedAt);
    assert.equal(fs.existsSync(path.join(state, 'approvals', `${approvalId}.lock`)), true);

    // Replaying the same single-use approval must be rejected and must not
    // create a second job or process.
    const replay = await client.call('agent.run', { ...args, approval_id: approvalId });
    assert.equal(replay.status, 'denied');
    assert.equal(replay.code, 'APPROVAL_ALREADY_CONSUMED');
    assert.equal(countJobs(state), jobsBefore + 1);
  });

  await checkAsync('audit.approval_and_agent_events', async () => {
    const events = readAudit(state);
    assert.ok(events.some((entry) => entry.event === 'approval.local_decision' && entry.decision === 'approved'));
    assert.ok(events.some((entry) => entry.event === 'approval.decision' && entry.decision === 'consumed'));
    const started = events.filter((entry) => entry.event === 'agent.started' && entry.approvalId === approvalId);
    assert.equal(started.length, 1);
    assert.ok(events.some((entry) => entry.event === 'agent.unavailable' && entry.agentId === 'probe_agent' && entry.result === 'denied'));
  });

  client.child.stdin.end();
  await new Promise((resolve) => setTimeout(resolve, 500));
}

async function main() {
  unitTests();
  await integrationTests();
  const passed = results.filter((item) => item.status === 'PASS').length;
  const failed = results.filter((item) => item.status === 'FAIL').length;
  fs.writeFileSync(EVIDENCE, `${JSON.stringify({
    version: 'agent-availability',
    observedUtc: new Date().toISOString(),
    cacheTtlMs: AGENT_CACHE_MS,
    summary: { total: results.length, passed, failed },
    checks: results
  }, null, 2)}\n`, 'utf8');
  console.log(`\n${passed} passed, ${failed} failed`);
  console.log(`Evidence: ${EVIDENCE}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('Harness crashed:', error);
  process.exitCode = 1;
});

