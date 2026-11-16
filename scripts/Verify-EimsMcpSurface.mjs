// Verify the exact MCP tool surface and agent availability exposed by the
// control plane, and record it as evidence.
//
// This proves what the *local server* exposes. It cannot prove what a ChatGPT
// host has cached: the host catalog is refreshed on the user's side and is
// recorded as a separate dependency.
//
// Usage: node scripts/Verify-EimsMcpSurface.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const EVIDENCE = path.join(REPO, 'evidence', 'v6-mcp-surface.json');
const STATE = path.join(os.tmpdir(), `chathand-surface-${randomUUID()}`);

const EXPECTED = [
  'agent.cancel', 'agent.list', 'agent.run',
  'dwb_broker_status', 'dwb_session_status',
  'jobs.ack_result', 'jobs.get_result', 'jobs.list', 'jobs.wait',
  'workspace.apply_patch', 'workspace.diff', 'workspace.get_artifact',
  'workspace.inspect', 'workspace.job_status', 'workspace.read_file',
  'workspace.run_command', 'workspace.run_tests', 'workspace.search'
].sort();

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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout ${method}`)); }, 60000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (name, args = {}) => {
    const message = await rpc('tools/call', { name, arguments: args, _meta: { 'openai/session': 'surface-verify' } });
    if (message.error) return { isError: true, structured: { code: message.error.message } };
    const result = message.result || {};
    return {
      isError: result.isError === true,
      structured: result.structuredContent || {},
      text: (result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n')
    };
  };
  return { child, rpc, call, stop: async () => { try { child.stdin.end(); } catch { /* noop */ } await new Promise((r) => setTimeout(r, 200)); try { child.kill(); } catch { /* noop */ } } };
}

const records = [];
function check(name, fn) {
  return Promise.resolve().then(fn).then((detail) => {
    records.push({ name, status: 'PASS', detail });
    console.log(`PASS  ${name}`);
  }).catch((error) => {
    records.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  });
}

const client = startClient();
try {
  await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'surface', version: '1' } });

  await check('surface.exact_tool_names', async () => {
    const list = await client.rpc('tools/list', {});
    const names = list.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, EXPECTED);
    return { count: names.length, tools: names };
  });

  await check('surface.job_tools_callable', async () => {
    const list = await client.call('jobs.list', { project: 'eims' });
    assert.equal(list.isError, false, list.text);
    const missing = await client.call('jobs.wait', { project: 'eims', jobId: randomUUID() });
    assert.equal(missing.isError, true);
    assert.equal(missing.structured.code, 'JOB_NOT_FOUND');
    const result = await client.call('jobs.get_result', { project: 'eims', jobId: randomUUID() });
    assert.equal(result.structured.code, 'JOB_NOT_FOUND');
    const ack = await client.call('jobs.ack_result', { project: 'eims', jobId: randomUUID() });
    assert.equal(ack.structured.code, 'JOB_NOT_FOUND');
    return { jobsListCount: list.structured.count, notFoundCodes: ['jobs.wait', 'jobs.get_result', 'jobs.ack_result'] };
  });

  await check('surface.agent_registry', async () => {
    const res = await client.call('agent.list');
    assert.equal(res.isError, false, res.text);
    const agents = Object.fromEntries(res.structured.agents.map((agent) => [agent.agentId, agent]));
    return {
      opencode: { available: agents.opencode?.available, reason: agents.opencode?.reason, version: agents.opencode?.version },
      claude_code: { available: agents.claude_code?.available, reason: agents.claude_code?.reason, version: agents.claude_code?.version },
      codex: { available: agents.codex?.available, reason: agents.codex?.reason }
    };
  });

  await check('surface.server_version', async () => {
    const res = await client.call('dwb_broker_status');
    assert.equal(res.isError, false);
    return {
      server: res.structured.plane,
      policyVersion: res.structured.policyVersion,
      exposedTools: res.structured.exposedTools.length,
      relay: res.structured.relay
    };
  });
} finally {
  await client.stop();
  const passed = records.filter((item) => item.status === 'PASS').length;
  const failed = records.filter((item) => item.status === 'FAIL').length;
  const evidence = {
    version: 'v6',
    observedUtc: new Date().toISOString(),
    stage: 'mcp-surface-verification',
    note: 'Local server surface only. A ChatGPT host catalog refresh is a user-side action and is NOT proven here.',
    summary: { total: records.length, passed, failed },
    checks: records
  };
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`\n${passed} passed, ${failed} failed`);
  console.log(`Evidence: ${EVIDENCE}`);
  if (failed > 0) process.exitCode = 1;
}
