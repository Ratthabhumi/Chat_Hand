// Real writer-mode smoke for the Auto Job Relay.
//
// Two phases so a human can approve out of band:
//
//   node scripts/Smoke-EimsWriterRelay.mjs --request
//   node scripts/Smoke-EimsWriterRelay.mjs --complete <approvalId>
//
// The agent writes exactly one file inside a disposable sandbox directory. The
// scope is that directory and nothing else; the EIMS worktree is compared before
// and after, and every claim is written to evidence.
//
// Usage note: --request only creates the approval request. No agent runs until a
// human approves locally and --complete is called with the approval id.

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
const POLICY = path.join(REPO, 'gateway', 'policy.json'); // base policy, copied to STATE with a longer TTL
const WORKSPACE = 'C:\\Users\\MewMew\\Desktop\\Co-op\\EIMS';
const SANDBOX_REL = 'sandbox/relay-writer-smoke';
const FILE_REL = `${SANDBOX_REL}/probe.txt`;
const STATE = path.join(os.tmpdir(), 'chathand-writer-smoke');
// A smoke approval is a human-gated decision that may take a while, so this
// disposable run uses a longer TTL. Single-use and payload binding are unchanged.
const SMOKE_POLICY = path.join(STATE, 'policy.json');
const SESSION = `v1/writer-smoke-${randomUUID().slice(0, 8)}`;
const EVIDENCE = path.join(REPO, 'evidence', 'v6-writer-smoke.json');
const AGENT = process.env.SMOKE_AGENT || 'claude_code';
const PROMPT = [
  'Create exactly one file named probe.txt in the current directory.',
  'Content must be exactly two lines:',
  'RELAY-WRITER-SMOKE',
  'OK',
  'Do not create, modify, move or delete any other file. Do not read .env or key files.'
].join('\n');

function gitState() {
  const status = spawnSync('git', ['-C', WORKSPACE, 'status', '--porcelain'], { encoding: 'utf8' });
  const head = spawnSync('git', ['-C', WORKSPACE, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const branch = spawnSync('git', ['-C', WORKSPACE, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
  const lines = (status.stdout || '').split('\n').filter(Boolean).map((line) => line.replace(/\r$/, ''));
  return { branch: (branch.stdout || '').trim(), head: (head.stdout || '').trim(), lines };
}

function startClient() {
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: SMOKE_POLICY, CHATHAND_PROJECT: 'eims' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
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
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  child.stderr.on('data', (chunk) => process.stderr.write(`[plane] ${chunk}`));
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout ${method}`)); }, 240000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (name, args = {}) => {
    const message = await rpc('tools/call', { name, arguments: args, _meta: { 'openai/session': SESSION } });
    if (message.error) return { isError: true, structured: { code: message.error.message } };
    const result = message.result || {};
    return {
      isError: result.isError === true,
      structured: result.structuredContent || {},
      text: (result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n')
    };
  };
  return {
    rpc,
    call,
    stop: async () => { try { child.stdin.end(); } catch { /* noop */ } await new Promise((r) => setTimeout(r, 300)); try { child.kill(); } catch { /* noop */ } }
  };
}

function baseArgs() {
  return {
    project: 'eims',
    agentId: AGENT,
    role: 'writer',
    cwd: SANDBOX_REL,
    scope: [SANDBOX_REL],
    prompt: PROMPT,
    timeoutSec: 300
  };
}

async function request() {
  fs.mkdirSync(STATE, { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, SANDBOX_REL), { recursive: true });
  const before = gitState();
  fs.writeFileSync(path.join(STATE, 'before.json'), JSON.stringify({ observedUtc: new Date().toISOString(), session: SESSION, agent: AGENT, ...before }, null, 2));

  const client = startClient();
  try {
    await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'writer-smoke', version: '1' } });
    const res = await client.call('agent.run', baseArgs());
    assert.equal(res.structured.status, 'approval_required', res.text);
    const record = JSON.parse(fs.readFileSync(path.join(STATE, 'approvals', `${res.structured.approvalId}.json`), 'utf8'));
    const payload = {
      approvalId: res.structured.approvalId,
      agent: AGENT,
      role: 'writer',
      scope: [SANDBOX_REL],
      cwd: SANDBOX_REL,
      approvalOperation: record.operation,
      approvalTarget: record.target,
      approvalSummary: record.summary,
      promptInPreview: String(record.preview || '').includes('probe.txt'),
      expiresAt: record.expiresAt,
      approveCommand: `node "${APPROVE}" ${res.structured.approvalId} --state-dir "${STATE}" --approve`,
      note: 'No agent runs until this approval is granted locally.'
    };
    fs.writeFileSync(path.join(STATE, 'request.json'), JSON.stringify(payload, null, 2));
    // A double-clickable helper: no environment variables, no shell quoting.
    fs.writeFileSync(
      path.join(STATE, 'approve.cmd'),
      ['@echo off', `node "${APPROVE}" ${res.structured.approvalId} --state-dir "${STATE}" --approve`, 'echo.', 'pause'].join('\r\n'),
      'utf8'
    );
    console.log(JSON.stringify(payload, null, 2));
  } finally {
    await client.stop();
  }
}

const records = [];
function check(name, fn) {
  return Promise.resolve().then(fn).then((detail) => {
    records.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  }).catch((error) => {
    records.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  });
}

async function complete(approvalId) {
  assert.ok(/^[a-f0-9-]{36}$/.test(approvalId), 'approval id required');
  const requestInfo = JSON.parse(fs.readFileSync(path.join(STATE, 'request.json'), 'utf8'));
  const before = JSON.parse(fs.readFileSync(path.join(STATE, 'before.json'), 'utf8'));
  fs.mkdirSync(path.join(WORKSPACE, SANDBOX_REL), { recursive: true });
  fs.rmSync(path.join(WORKSPACE, FILE_REL), { force: true });

  const client = startClient();
  let jobId = null;
  try {
    await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'writer-smoke', version: '1' } });

    await check('writer.starts_only_after_approval', async () => {
      const res = await client.call('agent.run', { ...baseArgs(), approval_id: approvalId });
      assert.equal(res.isError, false, res.text);
      assert.equal(res.structured.status, 'started');
      jobId = res.structured.jobId;
      return { jobId, approvalId, sessionId: res.structured.sessionId, lifecycle: res.structured.lifecycle };
    });

    await check('writer.scope_and_role_recorded', async () => {
      assert.ok(jobId);
      const res = await client.call('workspace.job_status', { project: 'eims', jobId });
      const job = res.structured.job;
      assert.equal(job.role, 'writer');
      assert.deepEqual(job.scope, [SANDBOX_REL]);
      assert.equal(job.projectId, 'eims');
      return { role: job.role, scope: job.scope };
    });

    await check('writer.lock_acquired', async () => {
      const locksDir = path.join(STATE, 'locks', 'eims');
      const names = fs.existsSync(locksDir) ? fs.readdirSync(locksDir).filter((n) => n.endsWith('.json')) : [];
      assert.ok(names.length >= 1, 'writer lock must exist while the job runs');
      const lock = JSON.parse(fs.readFileSync(path.join(locksDir, names[0]), 'utf8'));
      assert.equal(lock.projectId, 'eims');
      return { lockFile: names[0], scope: lock.scope, pid: lock.pid };
    });

    await check('writer.bounded_wait_and_completion', async () => {
      assert.ok(jobId);
      let status = null;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const wait = await client.call('jobs.wait', { project: 'eims', jobId, waitMs: 40000, inlineBytes: 2048 });
        status = wait.structured.job ? wait.structured.job.status : null;
        if (status && ['completed', 'failed', 'timed_out', 'cancelled', 'interrupted'].includes(status)) {
          return { status, exitCode: wait.structured.job.exitCode };
        }
      }
      throw new Error(`job did not finish: ${status}`);
    });

    await check('writer.probe_file_exact_content', async () => {
      const file = path.join(WORKSPACE, FILE_REL);
      assert.equal(fs.existsSync(file), true, 'probe.txt must exist');
      const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
      assert.equal(text, 'RELAY-WRITER-SMOKE\nOK');
      return { bytes: fs.statSync(file).size, text };
    });

    await check('writer.artifact_split_and_hashes', async () => {
      assert.ok(jobId);
      const dir = path.join(STATE, 'artifacts', 'eims', jobId);
      const stdout = path.join(dir, 'stdout.log');
      const stderr = path.join(dir, 'stderr.log');
      assert.equal(fs.existsSync(stdout), true);
      assert.equal(fs.existsSync(stderr), true);
      const res = await client.call('jobs.get_result', { project: 'eims', jobId, stream: 'both', maxBytes: 8192 });
      assert.equal(res.isError, false, res.text);
      const { createHash } = await import('node:crypto');
      const stdoutHash = createHash('sha256').update(fs.readFileSync(stdout)).digest('hex');
      const stderrHash = createHash('sha256').update(fs.readFileSync(stderr)).digest('hex');
      assert.equal(res.structured.artifacts.stdout.sha256, stdoutHash);
      assert.equal(res.structured.artifacts.stderr.sha256, stderrHash);
      assert.equal(res.structured.artifacts.truncated, false);
      return {
        stdoutBytes: res.structured.artifacts.stdout.bytes,
        stderrBytes: res.structured.artifacts.stderr.bytes,
        stdoutSha256: stdoutHash,
        stderrSha256: stderrHash
      };
    });

    await check('writer.result_retrieved_exactly', async () => {
      const res = await client.call('jobs.get_result', { project: 'eims', jobId, stream: 'stdout', maxBytes: 8192 });
      assert.equal(res.isError, false, res.text);
      assert.equal(res.structured.job.exitCode, 0);
      assert.equal(res.structured.streams[0].eof, true);
      assert.ok(res.structured.delivery.retrievedAt, 'retrieval must be recorded');
      return { exitCode: res.structured.job.exitCode, retrievedAt: res.structured.delivery.retrievedAt };
    });

    await check('writer.ack_recorded', async () => {
      const res = await client.call('jobs.ack_result', { project: 'eims', jobId, note: 'writer smoke' });
      assert.equal(res.isError, false, res.text);
      assert.equal(res.structured.status, 'acknowledged');
      assert.ok(res.structured.acknowledgedAt);
      return { acknowledgedAt: res.structured.acknowledgedAt };
    });

    await check('writer.lock_released', async () => {
      const locksDir = path.join(STATE, 'locks', 'eims');
      const names = fs.existsSync(locksDir) ? fs.readdirSync(locksDir).filter((n) => n.endsWith('.json')) : [];
      assert.equal(names.length, 0, `writer lock still held: ${names.join(',')}`);
      return 'no writer lock remains';
    });

    await check('writer.no_out_of_scope_change', async () => {
      const after = gitState();
      const beforeLines = new Set(before.lines);
      const afterLines = new Set(after.lines);
      const added = [...afterLines].filter((line) => !beforeLines.has(line));
      const removed = [...beforeLines].filter((line) => !afterLines.has(line));
      // The only permitted change is the sandbox entry this task created.
      const outOfScope = [...added, ...removed].filter((line) => !line.includes(`sandbox/`));
      assert.deepEqual(outOfScope, [], `out-of-scope worktree change: ${outOfScope.join(' | ')}`);
      assert.equal(after.head, before.head);
      assert.equal(after.branch, before.branch);
      return { added, removed, head: after.head, branch: after.branch };
    });
  } finally {
    await client.stop();
    const passed = records.filter((item) => item.status === 'PASS').length;
    const failed = records.filter((item) => item.status === 'FAIL').length;
    const evidence = {
      version: 'v6',
      observedUtc: new Date().toISOString(),
      stage: 'writer-mode-smoke',
      agent: AGENT,
      note: AGENT === 'opencode'
        ? 'OpenCode writer smoke.'
        : 'OpenCode writer smoke was BLOCKED by provider credits; this run used the strongest supported alternative (Claude Code writer mode) through the same approval-gated path.',
      request: requestInfo,
      environment: { platform: process.platform, node: process.version, workspace: WORKSPACE, session: SESSION },
      summary: { total: records.length, passed, failed },
      job: { jobId, approvalId },
      checks: records
    };
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    const archiveDir = path.join(path.dirname(EVIDENCE), 'v6-writer-runs');
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(path.join(archiveDir, `${evidence.observedUtc.replace(/[:.]/g, '-')}.json`), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`\n${passed} passed, ${failed} failed`);
    console.log(`Evidence: ${EVIDENCE}`);
    if (failed > 0) process.exitCode = 1;
  }
}

const mode = process.argv[2];
if (mode === '--request') {
  await request();
} else if (mode === '--complete') {
  await complete(process.argv[3]);
} else {
  console.error('usage: node scripts/Smoke-EimsWriterRelay.mjs --request | --complete <approvalId>');
  process.exitCode = 2;
}
