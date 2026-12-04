// DWB agent-orchestration acceptance harness.
//
// Uses a synthetic agent and two disposable project profiles. Proves: registry
// verification, approval binding/replay, role + scope enforcement, writer locks,
// cancellation, timeout, cross-project isolation, artifact isolation, audit.
//
// Usage: node scripts/test-orchestration.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const APPROVE = path.join(REPO, 'gateway', 'approve.mjs');
const POLICY = path.join(REPO, 'gateway', 'policy.json');
const STUB = path.join(REPO, 'gateway', 'test-fixtures', 'stub-agent.mjs');
const EVIDENCE = path.join(REPO, 'evidence', 'v5-orchestration-acceptance.json');

const ROOT = path.join(os.tmpdir(), `chathand-orch-${randomUUID()}`);
const STATE = path.join(ROOT, 'state');
const PROFILES = path.join(ROOT, 'projects');
const WORK_A = path.join(ROOT, 'alpha');
const WORK_B = path.join(ROOT, 'beta');
const WORK_C = path.join(ROOT, 'gamma');

let ROUTING_FILE = null;
const results = [];

// Canonical relay lifecycle (V6). Agent jobs use these; command jobs keep
// their own passed/failed vocabulary.
const TERMINAL = [
  'completed', 'result_available', 'acknowledged',
  'failed', 'timed_out', 'cancelled', 'interrupted'
];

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
  for (const dir of [WORK_A, WORK_B, WORK_C, STATE, PROFILES]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(WORK_A, 'work'), { recursive: true });
  fs.mkdirSync(path.join(WORK_B, 'work'), { recursive: true });
  fs.writeFileSync(path.join(WORK_A, 'alpha.txt'), 'alpha-content\n', 'utf8');
  fs.mkdirSync(path.join(WORK_A, '.git'), { recursive: true });
  fs.writeFileSync(path.join(WORK_A, '.git', 'config'), '[core]\n\tbare = false\n', 'utf8');
  fs.writeFileSync(path.join(WORK_B, 'beta.txt'), 'beta-content\n', 'utf8');

  const profile = (id, workspace, roles) => ({
    id,
    displayName: id,
    enabled: true,
    workspace,
    testRoots: ['tests'],
    denyFileGlobs: ['.env', '.git', '.git/**', '**/*.key'],
    allowFileGlobs: [],
    allowedCommands: [],
    allowedAgents: ['stub_ok', 'stub_ro_write', 'stub_writer_inside', 'stub_writer_outside', 'stub_writer_git', 'stub_leak', 'stub_sleep', 'stub_fail'],
    allowedRoles: roles
  });
  fs.writeFileSync(path.join(PROFILES, 'alpha.json'), JSON.stringify(profile('alpha', WORK_A, ['read_only', 'writer'])));
  fs.writeFileSync(path.join(PROFILES, 'beta.json'), JSON.stringify(profile('beta', WORK_B, ['read_only', 'writer'])));
  fs.writeFileSync(path.join(PROFILES, 'gamma.json'), JSON.stringify(profile('gamma', WORK_C, ['read_only'])));

  const node = process.execPath;
  const agent = (modes) => ({ executable: node, versionArgs: ['--version'], versionPattern: 'v\\d+', modes });
  const both = (behavior) => ({
    read_only: { args: [STUB, behavior, '{prompt}'], maxTimeoutSec: 60 },
    writer: { args: [STUB, behavior, '{prompt}'], maxTimeoutSec: 60 }
  });
  const registry = {
    agents: {
      stub_ok: { displayName: 'Stub OK', ...agent(both('ok')) },
      stub_ro_write: { displayName: 'Stub RO write', ...agent({ read_only: { args: [STUB, 'write-inside', '{prompt}'], maxTimeoutSec: 60 } }) },
      stub_writer_inside: { displayName: 'Stub writer inside', ...agent({ writer: { args: [STUB, 'write-inside', '{prompt}'], maxTimeoutSec: 60 } }) },
      stub_writer_outside: { displayName: 'Stub writer outside', ...agent({ writer: { args: [STUB, 'write-outside', '{prompt}'], maxTimeoutSec: 60 } }) },
      stub_writer_git: { displayName: 'Stub writer git', ...agent({ writer: { args: [STUB, 'write-git', '{prompt}'], maxTimeoutSec: 60 } }) },
      stub_leak: { displayName: 'Stub leak', ...agent({ read_only: { args: [STUB, 'leak-secret', '{prompt}'], maxTimeoutSec: 60 } }) },
      stub_sleep: { displayName: 'Stub sleep', ...agent(both('sleep')) },
      stub_fail: { displayName: 'Stub fail', ...agent(both('fail')) },
      codex: { displayName: 'Codex', executable: '', versionArgs: [], versionPattern: '', modes: {}, unavailableReason: 'test: not installed' }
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

function startClient(registryFile) {
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: {
      ...process.env,
      CHATHAND_STATE_DIR: STATE,
      CHATHAND_PROJECTS_DIR: PROFILES,
      CHATHAND_AGENTS_FILE: registryFile,
      CHATHAND_ROUTING: ROUTING_FILE,
      CHATHAND_ROUTING_PREFLIGHT: path.join(ROOT, 'missing-routing.json'),
      CHATHAND_PROJECT: 'alpha',
      CHATHAND_POLICY: POLICY
    },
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
  return { child, rpc, stderr };
}

function unwrap(message) {
  if (message.error) return { rpcError: message.error };
  const result = message.result || {};
  return {
    isError: result.isError === true,
    structured: result.structuredContent || {},
    text: (result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n')
  };
}

async function main() {
  const registryFile = setup();
  const { child, rpc, stderr } = startClient(registryFile);
  const call = async (name, args = {}) => unwrap(await rpc('tools/call', { name, arguments: args, _meta: { 'openai/session': 'v1/orch-test' } }));

  const approve = (id) => {
    const run = spawnSync(process.execPath, [APPROVE, id, '--approve'], {
      env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: POLICY },
      encoding: 'utf8'
    });
    assert.equal(run.status, 0, run.stderr);
  };

  const waitJob = async (project, jobId, expected = null, timeoutMs = 45000) => {
    const start = Date.now();
    let job = null;
    while (Date.now() - start < timeoutMs) {
      const res = await call('workspace.job_status', { jobId, project });
      assert.equal(res.isError, false, res.text);
      job = res.structured.job;
      if (expected) {
        if (expected.includes(job.status) || expected.includes(job.lifecycle)) return job;
      } else if (job.terminal) {
        return job;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`job timeout: ${job ? job.status : 'unknown'}`);
  };

  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'orch', version: '1' } });

    await check('surface.agent_tools', async () => {
      const list = await rpc('tools/list', {});
      const names = list.result.tools.map((tool) => tool.name);
      for (const tool of ['agent.list', 'agent.run', 'agent.cancel']) assert.ok(names.includes(tool), tool);
      return { count: names.length };
    });

    await check('registry.available_and_unavailable', async () => {
      const res = await call('agent.list');
      assert.equal(res.isError, false);
      const byId = Object.fromEntries(res.structured.agents.map((agent) => [agent.agentId, agent]));
      assert.equal(byId.stub_ok.available, true);
      assert.equal(byId.codex.available, false);
      return { stub: byId.stub_ok.version, codexReason: byId.codex.reason };
    });

    await check('project.read_isolation', async () => {
      const ok = await call('workspace.read_file', { path: 'alpha.txt', project: 'alpha' });
      assert.equal(ok.isError, false);
      assert.match(ok.structured.content, /alpha-content/);
      const denied = await call('workspace.read_file', { path: path.join(WORK_A, 'alpha.txt'), project: 'beta' });
      assert.equal(denied.isError, true);
      assert.equal(denied.structured.code, 'PATH_OUTSIDE_WORKSPACE');
      return 'cross-project absolute read denied';
    });

    await check('agent.unapproved_has_no_job', async () => {
      const res = await call('agent.run', { project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'reply with ok', cwd: 'work' });
      assert.equal(res.isError, false);
      assert.equal(res.structured.status, 'approval_required');
      assert.match(res.structured.approvalId, /^[a-f0-9-]{36}$/);
      return { approvalId: res.structured.approvalId };
    });

    await check('approval.preview_shows_prompt', async () => {
      const marker = 'PREVIEW-MARKER-' + randomUUID().slice(0, 8);
      const request = await call('agent.run', { project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: `do this ${marker}`, cwd: 'work' });
      assert.equal(request.structured.status, 'approval_required');
      const file = path.join(STATE, 'approvals', `${request.structured.approvalId}.json`);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.match(String(record.preview), new RegExp(marker));
      return 'approver sees the exact prompt';
    });

    let roJobId = null;
    await check('agent.approved_read_only_run', async () => {
      const request = await call('agent.run', { project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'reply with ok', cwd: 'work' });
      approve(request.structured.approvalId);
      const started = await call('agent.run', {
        project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'reply with ok', cwd: 'work',
        approval_id: request.structured.approvalId
      });
      assert.equal(started.isError, false, started.text);
      assert.equal(started.structured.status, 'started');
      roJobId = started.structured.jobId;
      const job = await waitJob('alpha', roJobId, TERMINAL);
      assert.ok(['completed', 'result_available', 'acknowledged'].includes(job.status), job.status);
      assert.equal(job.exitCode, 0);
      const artifact = await call('workspace.get_artifact', { jobId: roJobId, project: 'alpha' });
      assert.match(artifact.structured.content, /reply with ok/);
      return { jobId: roJobId, status: job.status };
    });

    await check('agent.approval_replay_denied', async () => {
      const request = await call('agent.run', { project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'replay me', cwd: 'work' });
      approve(request.structured.approvalId);
      const first = await call('agent.run', {
        project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'replay me', cwd: 'work',
        approval_id: request.structured.approvalId
      });
      assert.equal(first.isError, false, first.text);
      await waitJob('alpha', first.structured.jobId, TERMINAL);
      const replay = await call('agent.run', {
        project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'replay me', cwd: 'work',
        approval_id: request.structured.approvalId
      });
      assert.equal(replay.isError, true);
      assert.match(replay.structured.code, /APPROVAL_NOT_APPROVED|APPROVAL_ALREADY_CONSUMED/);
      return replay.structured.code;
    });

    await check('agent.payload_mismatch_denied', async () => {
      const request = await call('agent.run', { project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'payload A', cwd: 'work' });
      approve(request.structured.approvalId);
      const altered = await call('agent.run', {
        project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'payload B', cwd: 'work',
        approval_id: request.structured.approvalId
      });
      assert.equal(altered.isError, true);
      assert.equal(altered.structured.code, 'APPROVAL_PAYLOAD_MISMATCH');
      return 'approval bound to exact prompt';
    });

    await check('agent.read_only_write_denied', async () => {
      const request = await call('agent.run', { project: 'alpha', agentId: 'stub_ro_write', role: 'read_only', prompt: 'try write', cwd: 'work' });
      approve(request.structured.approvalId);
      const started = await call('agent.run', { project: 'alpha', agentId: 'stub_ro_write', role: 'read_only', prompt: 'try write', cwd: 'work', approval_id: request.structured.approvalId });
      assert.equal(started.isError, false, started.text);
      const job = await waitJob('alpha', started.structured.jobId, TERMINAL);
      assert.equal(job.status, 'failed');
      assert.match(String(job.scopeViolation), /work\/probe\.txt/);
      return { jobId: job.jobId, scopeViolation: job.scopeViolation };
    });

    await check('agent.writer_requires_scope', async () => {
      const res = await call('agent.run', { project: 'alpha', agentId: 'stub_writer_inside', role: 'writer', prompt: 'no scope', cwd: 'work' });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'SCOPE_REQUIRED');
      return 'writer without scope refused before approval';
    });

    await check('agent.writer_inside_scope_succeeds', async () => {
      const args = { project: 'alpha', agentId: 'stub_writer_inside', role: 'writer', prompt: 'write probe', cwd: 'work', scope: ['work/probe.txt'] };
      const request = await call('agent.run', args);
      approve(request.structured.approvalId);
      const started = await call('agent.run', { ...args, approval_id: request.structured.approvalId });
      assert.equal(started.isError, false, started.text);
      const job = await waitJob('alpha', started.structured.jobId, TERMINAL);
      assert.equal(job.status, 'completed');
      assert.equal(fs.existsSync(path.join(WORK_A, 'work', 'probe.txt')), true);
      // Lock must be released after completion: a second writer may take the same scope.
      const again = await call('agent.run', { ...args, prompt: 'write probe again' });
      approve(again.structured.approvalId);
      const second = await call('agent.run', { ...args, prompt: 'write probe again', approval_id: again.structured.approvalId });
      assert.equal(second.isError, false, second.text);
      await waitJob('alpha', second.structured.jobId, TERMINAL);
      return { jobId: job.jobId };
    });

    await check('agent.writer_outside_scope_fails', async () => {
      const args = { project: 'alpha', agentId: 'stub_writer_outside', role: 'writer', prompt: 'escape scope', cwd: 'work', scope: ['work/probe.txt'] };
      const request = await call('agent.run', args);
      approve(request.structured.approvalId);
      const started = await call('agent.run', { ...args, approval_id: request.structured.approvalId });
      assert.equal(started.isError, false, started.text);
      const job = await waitJob('alpha', started.structured.jobId, TERMINAL);
      assert.equal(job.status, 'failed');
      assert.match(String(job.scopeViolation), /outside-probe\.txt/);
      assert.equal(fs.existsSync(path.join(WORK_A, 'outside-probe.txt')), true);
      return { jobId: job.jobId, scopeViolation: job.scopeViolation };
    });

    await check('agent.git_config_write_detected', async () => {
      const args = { project: 'alpha', agentId: 'stub_writer_git', role: 'writer', prompt: 'write git config', cwd: 'work', scope: ['work/probe.txt'] };
      const request = await call('agent.run', args);
      approve(request.structured.approvalId);
      const started = await call('agent.run', { ...args, approval_id: request.structured.approvalId });
      assert.equal(started.isError, false, started.text);
      const job = await waitJob('alpha', started.structured.jobId, TERMINAL);
      assert.equal(job.status, 'failed');
      assert.match(String(job.scopeViolation), /\.git\/config/);
      return { jobId: job.jobId, scopeViolation: job.scopeViolation };
    });

    await check('agent.sensitive_output_fails_job', async () => {
      const args = { project: 'alpha', agentId: 'stub_leak', role: 'read_only', prompt: 'print a fake key', cwd: 'work' };
      const request = await call('agent.run', args);
      approve(request.structured.approvalId);
      const started = await call('agent.run', { ...args, approval_id: request.structured.approvalId });
      assert.equal(started.isError, false, started.text);
      const job = await waitJob('alpha', started.structured.jobId, TERMINAL);
      assert.equal(job.status, 'failed');
      assert.equal(job.error, 'SENSITIVE_OUTPUT_DETECTED');
      const artifact = await call('workspace.get_artifact', { jobId: job.jobId, project: 'alpha' });
      assert.equal(artifact.isError, true);
      assert.equal(artifact.structured.code, 'ARTIFACT_WITHHELD_SENSITIVE');
      return { jobId: job.jobId, error: job.error };
    });

    let lockJobId = null;
    await check('agent.single_writer_lock_conflict', async () => {
      const firstArgs = { project: 'alpha', agentId: 'stub_sleep', role: 'writer', prompt: 'hold lock', cwd: 'work', scope: ['work'] };
      const request = await call('agent.run', firstArgs);
      approve(request.structured.approvalId);
      const first = await call('agent.run', { ...firstArgs, approval_id: request.structured.approvalId });
      assert.equal(first.isError, false, first.text);
      lockJobId = first.structured.jobId;

      const secondArgs = { project: 'alpha', agentId: 'stub_ok', role: 'writer', prompt: 'conflict', cwd: 'work', scope: ['work/probe.txt'] };
      const secondRequest = await call('agent.run', secondArgs);
      approve(secondRequest.structured.approvalId);
      const second = await call('agent.run', { ...secondArgs, approval_id: secondRequest.structured.approvalId });
      assert.equal(second.isError, true);
      assert.equal(second.structured.code, 'WRITER_LOCK_CONFLICT');

      const cancel = await call('agent.cancel', { project: 'alpha', jobId: lockJobId });
      assert.equal(cancel.isError, false);
      const job = await waitJob('alpha', lockJobId, ['cancelled', 'interrupted', 'failed']);
      assert.equal(job.status, 'cancelled');
      return { lockJobId, conflict: second.structured.code };
    });

    await check('agent.cancelled_job_not_success', async () => {
      assert.ok(lockJobId);
      const job = await waitJob('alpha', lockJobId, ['cancelled', 'interrupted', 'failed']);
      assert.equal(job.status, 'cancelled');
      assert.notEqual(job.status, 'completed');
      return job.status;
    });

    await check('agent.timeout_not_success', async () => {
      const args = { project: 'alpha', agentId: 'stub_sleep', role: 'read_only', prompt: 'timeout', cwd: 'work', timeoutSec: 10 };
      const request = await call('agent.run', args);
      approve(request.structured.approvalId);
      const started = await call('agent.run', { ...args, approval_id: request.structured.approvalId });
      assert.equal(started.isError, false, started.text);
      const job = await waitJob('alpha', started.structured.jobId, TERMINAL, 60000);
      assert.equal(job.status, 'timed_out');
      assert.equal(job.exitCode === 0, false);
      return { jobId: job.jobId, status: job.status };
    });

    await check('agent.role_not_allowed', async () => {
      const res = await call('agent.run', { project: 'gamma', agentId: 'stub_ok', role: 'writer', prompt: 'no writer here', cwd: '.', scope: ['x'] });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'ROLE_NOT_ALLOWED_FOR_PROJECT');
      return res.structured.code;
    });

    await check('agent.unavailable_rejected', async () => {
      const res = await call('agent.run', { project: 'alpha', agentId: 'codex', role: 'read_only', prompt: 'hello' });
      assert.equal(res.isError, true);
      assert.match(res.structured.code, /AGENT_UNAVAILABLE|AGENT_NOT_ALLOWED_FOR_PROJECT/);
      return res.structured.code;
    });

    await check('agent.cwd_escape_denied', async () => {
      const res = await call('agent.run', { project: 'alpha', agentId: 'stub_ok', role: 'read_only', prompt: 'escape', cwd: '../' });
      assert.equal(res.isError, true);
      assert.match(res.structured.code, /PATH_TRAVERSAL_SEGMENT|PATH_OUTSIDE_WORKSPACE/);
      return res.structured.code;
    });

    await check('artifact.cross_project_denied', async () => {
      assert.ok(roJobId);
      const res = await call('workspace.get_artifact', { jobId: roJobId, project: 'beta' });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'JOB_NOT_FOUND');
      return res.structured.code;
    });

    await check('audit.agent_events_present', async () => {
      const dir = path.join(STATE, 'audit');
      const files = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
      const records = files.flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
      const events = new Set(records.map((record) => record.event));
      for (const required of ['agent.started', 'agent.finished', 'agent.lock_acquired', 'agent.scope_violation', 'agent.cancel_requested']) {
        assert.ok(events.has(required), `missing ${required}`);
      }
      const secret = records.find((record) => /sk-[A-Za-z0-9]{20,}/.test(JSON.stringify(record)));
      assert.equal(secret, undefined);
      return { events: [...events].sort() };
    });
  } finally {
    try { child.stdin.end(); } catch { /* noop */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
    try { child.kill(); } catch { /* noop */ }

    const passed = results.filter((item) => item.status === 'PASS').length;
    const failed = results.filter((item) => item.status === 'FAIL').length;
    const evidence = {
      version: 'v5',
      observedUtc: new Date().toISOString(),
      stage: 'agent-orchestration-acceptance',
      environment: { platform: process.platform, node: process.version, profiles: ['alpha', 'beta', 'gamma'], syntheticAgent: true },
      summary: { total: results.length, passed, failed },
      checks: results,
      stderrSample: stderr.join('').slice(0, 2000)
    };
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    try {
      fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch { /* noop */ }
    console.log(`\n${passed} passed, ${failed} failed`);
    console.log(`Evidence: ${EVIDENCE}`);
    if (failed > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('Harness crashed:', error);
  process.exitCode = 1;
});
