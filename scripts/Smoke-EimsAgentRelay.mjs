// Real-agent end-to-end smoke for the Auto Job Relay.
//
// Launches one approved READ-ONLY OpenCode job against the real EIMS workspace
// through the control plane, waits with the bounded relay, retrieves the result,
// and verifies that the EIMS worktree did not change.
//
// This proves the local relay and a real agent. It does NOT prove ChatGPT
// delivery: only the owner's ChatGPT account can demonstrate that.
//
// Usage: node scripts/Smoke-EimsAgentRelay.mjs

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
const WORKSPACE = 'C:\\Users\\MewMew\\Desktop\\Co-op\\EIMS';
const EVIDENCE = path.join(REPO, 'evidence', 'v6-real-relay-e2e.json');
const SESSION = `v1/smoke-relay-${randomUUID().slice(0, 8)}`;
const STATE = path.join(os.tmpdir(), `chathand-smoke-${randomUUID()}`);
// Which real agent to exercise. Both are registered read-only agents; the relay
// path is identical. An external provider can refuse one agent and not another.
const AGENT = process.env.SMOKE_AGENT || 'opencode';

const started = [];
const records = [];

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then((detail) => {
      records.push({ name, status: 'PASS', detail: detail ?? null });
      console.log(`PASS  ${name}`);
    })
    .catch((error) => {
      records.push({ name, status: 'FAIL', detail: String(error.message || error) });
      console.log(`FAIL  ${name}: ${error.message}`);
    });
}

function gitState() {
  const status = spawnSync('git', ['-C', WORKSPACE, 'status', '--porcelain'], { encoding: 'utf8' });
  const head = spawnSync('git', ['-C', WORKSPACE, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const branch = spawnSync('git', ['-C', WORKSPACE, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
  const lines = (status.stdout || '').split('\n').filter(Boolean);
  return {
    branch: (branch.stdout || '').trim(),
    head: (head.stdout || '').trim(),
    entries: lines.length,
    modified: lines.filter((line) => !line.startsWith('??')).length,
    untracked: lines.filter((line) => line.startsWith('??')).length
  };
}

function startClient() {
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_PROJECT: 'eims' },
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
  return { child, call, rpc, stop: async () => { try { child.stdin.end(); } catch { /* noop */ } await new Promise((r) => setTimeout(r, 200)); try { child.kill(); } catch { /* noop */ } } };
}

async function main() {
  fs.mkdirSync(STATE, { recursive: true });
  const before = gitState();
  const client = startClient();
  let jobId = null;
  try {
    await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'relay-smoke', version: '1' } });

    await check('real.agent_registry', async () => {
      const res = await client.call('agent.list');
      assert.equal(res.isError, false, res.text);
      const opencode = res.structured.agents.find((agent) => agent.agentId === AGENT);
      assert.ok(opencode, `${AGENT} must be registered`);
      assert.equal(opencode.available, true, opencode.reason || `${AGENT} unavailable`);
      return { version: opencode.version };
    });

    await check('real.approved_read_only_job', async () => {
      const args = {
        project: 'eims',
        agentId: AGENT,
        role: 'read_only',
        cwd: '.',
        prompt: 'Do not modify any file. Report only: (1) the current git branch name, (2) how many modified tracked files `git status --porcelain` shows. Keep the answer under 5 lines.'
      };
      const request = await client.call('agent.run', args);
      assert.equal(request.structured.status, 'approval_required', request.text);
      const approval = spawnSync(process.execPath, [APPROVE, request.structured.approvalId, '--approve'], {
        env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: POLICY },
        encoding: 'utf8'
      });
      assert.equal(approval.status, 0, approval.stderr);
      const job = await client.call('agent.run', { ...args, approval_id: request.structured.approvalId });
      assert.equal(job.isError, false, job.text);
      jobId = job.structured.jobId;
      started.push(jobId);
      return { jobId, sessionId: job.structured.sessionId };
    });

    await check('real.bounded_wait_returns_result', async () => {
      assert.ok(jobId);
      const wait = await client.call('jobs.wait', { project: 'eims', jobId, waitMs: 40000, inlineBytes: 4096 });
      const terminal = wait.structured.status === 'ok';
      assert.ok(terminal || wait.structured.status === 'still_running', wait.text);
      return {
        status: wait.structured.status,
        jobStatus: wait.structured.job ? wait.structured.job.status : null,
        elapsedNote: terminal ? 'completed within one bounded wait' : 'still running after the bounded wait'
      };
    });

    await check('real.result_retrieved_with_integrity', async () => {
      assert.ok(jobId);
      let res = null;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        res = await client.call('jobs.get_result', { project: 'eims', jobId, maxBytes: 4096 });
        if (!res.isError) break;
        if (res.structured.code !== 'RESULT_NOT_AVAILABLE') break;
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      assert.equal(res.isError, false, res.text);
      assert.ok(['completed', 'failed', 'timed_out', 'interrupted'].includes(res.structured.job.status), res.text);
      assert.match(res.structured.artifacts.stdout.sha256 || '', /^[a-f0-9]{64}$/);
      assert.ok(res.structured.delivery.retrievedAt, 'retrieval must be recorded');
      assert.equal(res.structured.delivery.acknowledgedAt, null, 'retrieval is not acknowledgement');
      return {
        jobStatus: res.structured.job.status,
        exitCode: res.structured.job.exitCode,
        artifactBytes: res.structured.artifacts.stdout.totalBytes,
        sha256: res.structured.artifacts.stdout.sha256,
        stderrPreview: (res.structured.streams.find((item) => item.stream === 'stderr')?.content || '').slice(0, 200)
      };
    });

    await check('real.agent_completed_successfully', async () => {
      assert.ok(jobId);
      const res = await client.call('jobs.get_result', { project: 'eims', jobId, stream: 'both', maxBytes: 4096 });
      assert.equal(res.isError, false, res.text);
      // An external provider can refuse the agent (credits, quota, network).
      // That is an agent failure, not a relay failure, and it must be visible
      // rather than hidden behind a green run.
      assert.equal(res.structured.job.status, 'completed',
        `agent did not complete: status=${res.structured.job.status} exit=${res.structured.job.exitCode} ` +
        `stderr=${(res.structured.streams.find((item) => item.stream === 'stderr')?.content || '').slice(0, 300)}`);
      assert.equal(res.structured.job.exitCode, 0);
      const stdout = res.structured.streams.find((item) => item.stream === 'stdout')?.content || '';
      assert.ok(stdout.length > 0, 'stdout must not be empty');
      return { preview: stdout.slice(0, 200) };
    });

    await check('real.acknowledged', async () => {
      const res = await client.call('jobs.ack_result', { project: 'eims', jobId, note: 'smoke' });
      assert.equal(res.isError, false, res.text);
      assert.equal(res.structured.status, 'acknowledged');
      return { lifecycle: res.structured.job.lifecycle };
    });

    await check('real.worktree_unchanged', async () => {
      const after = gitState();
      assert.equal(after.head, before.head);
      assert.equal(after.branch, before.branch);
      assert.equal(after.entries, before.entries, `${before.entries} -> ${after.entries}`);
      assert.equal(after.modified, before.modified, `${before.modified} -> ${after.modified}`);
      return after;
    });
  } finally {
    await client.stop();
    const passed = records.filter((item) => item.status === 'PASS').length;
    const failed = records.filter((item) => item.status === 'FAIL').length;
    const evidence = {
      version: 'v6',
      observedUtc: new Date().toISOString(),
      stage: 'real-read-only-agent-relay-smoke',
      scope: `local relay + real agent (${AGENT}); ChatGPT delivery NOT tested here`,
      environment: { platform: process.platform, node: process.version, workspace: WORKSPACE, session: SESSION, agent: AGENT },
      summary: { total: records.length, passed, failed },
      checks: records,
      limitations: [
        'ChatGPT cannot be driven from this script: unsolicited message injection is not a supported platform capability.',
        'The scheduled-follow-up path must be verified in the owner account before it is claimed.'
      ]
    };
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    // Keep every run: a later rerun must not overwrite an earlier acceptance
    // record, and an external provider failure must stay visible.
    const archiveDir = path.join(path.dirname(EVIDENCE), 'v6-real-relay-runs');
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(path.join(archiveDir, `${evidence.observedUtc.replace(/[:.]/g, '-')}.json`), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`\n${passed} passed, ${failed} failed`);
    console.log(`Evidence: ${EVIDENCE}`);
    if (failed > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('Smoke crashed:', error);
  process.exitCode = 1;
});
