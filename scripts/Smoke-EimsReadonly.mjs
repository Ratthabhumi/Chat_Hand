// Read-only smoke test against the real EIMS workspace.
//
// Proves the control plane works on the actual target project without writing
// anything. It records the EIMS git status before and after; the two must be
// identical. No approval-gated tool is called.
//
// Usage: node scripts/Smoke-EimsReadonly.mjs
// Evidence: evidence/v4-eims-readonly-smoke.json

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const POLICY = path.join(REPO, 'gateway', 'policy.json');
const policy = JSON.parse(fs.readFileSync(POLICY, 'utf8'));
const EIMS = process.env.CHATHAND_WORKSPACE || policy.workspace;
const EVIDENCE = path.join(REPO, 'evidence', 'v4-eims-readonly-smoke.json');

function gitState() {
  const status = spawnSync('git', ['status', '--porcelain=v1'], { cwd: EIMS, encoding: 'utf8' });
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: EIMS, encoding: 'utf8' });
  return {
    head: (head.stdout || '').trim(),
    statusSha256: createHash('sha256').update(status.stdout || '').digest('hex'),
    changedEntries: (status.stdout || '').trim().split('\n').filter(Boolean).length
  };
}

function startClient() {
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: { ...process.env, CHATHAND_WORKSPACE: EIMS, CHATHAND_POLICY: POLICY },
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
  const rpc = (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeoutMs);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { child, rpc };
}

const checks = [];

async function main() {
  const before = gitState();
  const { child, rpc } = startClient();
  const callTool = async (name, args = {}) => {
    const message = await rpc('tools/call', { name, arguments: args, _meta: { 'openai/session': 'v1/eims-readonly-smoke' } });
    if (message.error) throw new Error(`${name}: ${message.error.message}`);
    const result = message.result || {};
    return {
      isError: result.isError === true,
      structured: result.structuredContent || {},
      text: (result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n')
    };
  };

  const run = async (name, fn) => {
    try {
      const detail = await fn();
      checks.push({ name, status: 'PASS', detail });
      console.log(`PASS  ${name}`);
    } catch (error) {
      checks.push({ name, status: 'FAIL', detail: String(error.message || error) });
      console.log(`FAIL  ${name}: ${error.message}`);
    }
  };

  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eims-readonly-smoke', version: '4.0.0' } });
    await run('protocol.initialize', () => {
      assert.equal(init.result.serverInfo.name, 'chathand-eims-control-plane');
      return { protocolVersion: init.result.protocolVersion };
    });

    await run('eims.broker_status', async () => {
      const res = await callTool('dwb_broker_status');
      assert.equal(res.structured.status, 'ready');
      assert.equal(path.resolve(res.structured.workspace).toLowerCase(), fs.realpathSync.native(EIMS).toLowerCase());
      return { workspace: res.structured.workspace };
    });

    await run('eims.inspect_root', async () => {
      const res = await callTool('workspace.inspect', { path: '.', depth: 1 });
      const names = res.structured.entries.map((entry) => entry.path.replace(/\\/g, '/'));
      assert.ok(names.includes('README.md'));
      assert.ok(names.includes('backend'));
      return { entries: res.structured.count, sample: names.slice(0, 8) };
    });

    await run('eims.read_readme', async () => {
      const res = await callTool('workspace.read_file', { path: 'README.md' });
      assert.equal(res.structured.status, 'ok');
      assert.ok(res.structured.bytes > 0);
      return { bytes: res.structured.bytes, sha256: res.structured.sha256, firstLine: res.structured.content.split('\n')[0].slice(0, 120) };
    });

    await run('eims.read_agents_md', async () => {
      const res = await callTool('workspace.read_file', { path: 'AGENTS.md' });
      assert.equal(res.structured.status, 'ok');
      return { bytes: res.structured.bytes, sha256: res.structured.sha256 };
    });

    await run('eims.search', async () => {
      const res = await callTool('workspace.search', { query: 'EIMS', maxResults: 10 });
      assert.equal(res.structured.status, 'ok');
      assert.ok(res.structured.count > 0);
      return { matches: res.structured.count, searchedFiles: res.structured.searchedFiles };
    });

    await run('eims.diff_readonly', async () => {
      const res = await callTool('workspace.diff');
      assert.ok(['ok', 'error'].includes(res.structured.status));
      return { statusExitCode: res.structured.statusExitCode, head: before.head };
    });

    await run('eims.deny_outside_c_drive', async () => {
      const message = await rpc('tools/call', { name: 'workspace.read_file', arguments: { path: 'C:\\Windows\\win.ini' } });
      assert.equal(message.result.isError, true);
      assert.equal(message.result.structuredContent.code, 'PATH_OUTSIDE_WORKSPACE');
      return message.result.structuredContent.code;
    });

    await run('eims.deny_secret_env', async () => {
      const message = await rpc('tools/call', { name: 'workspace.read_file', arguments: { path: '.env' } });
      assert.equal(message.result.isError, true);
      assert.equal(message.result.structuredContent.code, 'PATH_DENIED_BY_POLICY');
      return message.result.structuredContent.code;
    });
  } finally {
    try { child.stdin.end(); } catch { /* noop */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
    try { child.kill(); } catch { /* noop */ }

    const after = gitState();
    const unchanged = before.statusSha256 === after.statusSha256 && before.head === after.head;
    checks.push({
      name: 'eims.untouched_by_smoke',
      status: unchanged ? 'PASS' : 'FAIL',
      detail: { before, after }
    });
    console.log(`${unchanged ? 'PASS' : 'FAIL'}  eims.untouched_by_smoke`);

    const passed = checks.filter((check) => check.status === 'PASS').length;
    const failed = checks.filter((check) => check.status === 'FAIL').length;
    const evidence = {
      version: 'v4',
      observedUtc: new Date().toISOString(),
      stage: 'real-eims-read-only-smoke',
      workspace: EIMS,
      environment: { platform: process.platform, node: process.version },
      summary: { total: checks.length, passed, failed },
      checks
    };
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`\n${passed} passed, ${failed} failed`);
    console.log(`Evidence: ${EVIDENCE}`);
    if (failed > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('Smoke crashed:', error);
  process.exitCode = 1;
});
