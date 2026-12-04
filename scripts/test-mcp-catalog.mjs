// Chat_HAND v7 — MCP Tool Catalog Lifecycle & Operational Diagnostics Tests (Section 7.1 & 8).
//
// Proves:
//   - initialize capability declaration (listChanged: false for static immutable server)
//   - static tool registry immutability & deterministic catalog hash
//   - dynamic registry atomic update, notifications/tools/list_changed emission, no-op suppression
//   - JSON-RPC request vs notification distinction (no response to notifications)
//   - unknown notifications and cancellation handling without breaking request correlation
//   - per-session inventory staleness detection without cross-session/project leakage
//   - restart consistency & backward compatibility (exact 18-tool allowlist)
//   - all 12 operational diagnostic states, including honest host_catalog_unknown = UNKNOWN
//
// Usage: node scripts/test-mcp-catalog.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  createToolCatalog,
  classifyJsonRpcMessage,
  computeCatalogHash
} from '../gateway/lib/mcp-catalog.mjs';
import {
  evaluateDiagnostics,
  DIAGNOSTIC_STATE_IDS
} from '../gateway/lib/diagnostics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const POLICY = path.join(REPO, 'gateway', 'policy.json');
const EVIDENCE = path.join(REPO, 'evidence', 'v7-mcp-catalog-acceptance.json');

const ROOT = path.join(os.tmpdir(), `chathand-v7-mcp-${randomUUID()}`);
const WORKSPACE = path.join(ROOT, 'workspace');
const STATE = path.join(ROOT, 'state');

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

function setup() {
  fs.mkdirSync(path.join(WORKSPACE, 'src'), { recursive: true });
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, 'src', 'hello.txt'), 'hello v7\n', 'utf8');
  const git = (args) => spawnSync('git', args, { cwd: WORKSPACE, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'v7-test@example.invalid']);
  git(['config', 'user.name', 'V7 Test']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
}

function startServer({ session = 'v7/session-a', env = {} } = {}) {
  const healthFile = path.join(STATE, 'health.url');
  fs.writeFileSync(healthFile, 'http://127.0.0.1:9', 'utf8');
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: {
      ...process.env,
      CHATHAND_WORKSPACE: WORKSPACE,
      CHATHAND_STATE_DIR: STATE,
      CHATHAND_POLICY: POLICY,
      CHATHAND_TUNNEL_HEALTH_FILE: healthFile,
      CHATHAND_MONITOR: '0',
      ...env
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const unsolicited = [];
  const allIncoming = [];

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      allIncoming.push(msg);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      } else {
        unsolicited.push(msg);
      }
    }
  });

  const rpc = (method, params = {}, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const callTool = async (name, args = {}, overrideSession = session) => {
    const res = await rpc('tools/call', {
      name,
      arguments: args,
      _meta: { 'openai/session': overrideSession, 'openai/request_id': `req-${randomUUID()}` }
    });
    return {
      raw: res,
      isError: Boolean(res.result?.isError),
      structured: res.result?.structuredContent || null
    };
  };

  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    try { child.stdin.end(); } catch { /* noop */ }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* noop */ } resolve(); }, 3000);
  });

  return { child, rpc, notify, callTool, stop, unsolicited, allIncoming };
}

async function main() {
  setup();

  // --- Unit tests for mcp-catalog.mjs ---------------------------------------
  await check('mcp.jsonrpc_request_vs_notification_distinction', () => {
    assert.equal(classifyJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'ping' }).kind, 'request');
    assert.equal(classifyJsonRpcMessage({ jsonrpc: '2.0', id: 'abc', method: 'tools/list' }).kind, 'request');
    assert.equal(classifyJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }).kind, 'notification');
    assert.equal(classifyJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } }).kind, 'notification');
    assert.equal(classifyJsonRpcMessage({ jsonrpc: '1.0', id: 1, method: 'ping' }).kind, 'invalid');
    assert.equal(classifyJsonRpcMessage({ jsonrpc: '2.0', id: null, method: 'ping' }).kind, 'invalid');
    assert.equal(classifyJsonRpcMessage(null).kind, 'invalid');
    return 'request, notification, and invalid frames cleanly separated';
  });

  await check('mcp.static_tool_registry_immutable', () => {
    const tools = [{ name: 't.one', description: 'one', inputSchema: { type: 'object', properties: {} } }];
    const catalog = createToolCatalog(tools, { dynamic: false });
    assert.equal(catalog.listChanged, false);
    assert.deepEqual(catalog.getCapabilities(), { tools: { listChanged: false } });
    assert.throws(() => catalog.updateTools(tools), /CATALOG_IMMUTABLE/);
    assert.equal(catalog.hash, computeCatalogHash(tools));
    return { mode: catalog.snapshot().mode, hash: catalog.hash };
  });

  await check('mcp.dynamic_registry_atomic_update_and_notification', () => {
    const emitted = [];
    const t1 = [{ name: 't.one', description: 'one', inputSchema: { type: 'object', properties: {} } }];
    const t2 = [
      ...t1,
      { name: 't.two', description: 'two', inputSchema: { type: 'object', properties: {} } }
    ];
    const catalog = createToolCatalog(t1, {
      dynamic: true,
      onNotify: (msg) => emitted.push(msg)
    });
    assert.equal(catalog.listChanged, true);
    assert.deepEqual(catalog.getCapabilities(), { tools: { listChanged: true } });
    catalog.recordInitialize({ requestedProtocolVersion: '2025-06-18', sessionId: 'sess-1' });
    catalog.listTools({ sessionId: 'sess-1' });
    assert.equal(catalog.snapshot({ sessionId: 'sess-1' }).sessionInventoryStale, false);

    // No-op update must NOT emit notification
    const noop = catalog.updateTools(t1);
    assert.equal(noop.changed, false);
    assert.equal(noop.notified, false);
    assert.equal(emitted.length, 0);

    // Effective update emits exactly one notification with NO id member
    const updated = catalog.updateTools(t2);
    assert.equal(updated.changed, true);
    assert.equal(updated.notified, true);
    assert.equal(updated.version, 2);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].jsonrpc, '2.0');
    assert.equal(emitted[0].method, 'notifications/tools/list_changed');
    assert.equal(Object.prototype.hasOwnProperty.call(emitted[0], 'id'), false);

    // tools/list returns exact same inventory that generated the notification
    assert.equal(computeCatalogHash(catalog.listTools()), updated.hash);
    // Session 1 has not re-listed yet -> sessionInventoryStale = true
    assert.equal(catalog.snapshot({ sessionId: 'sess-1' }).sessionInventoryStale, true);
    // Re-listing clears staleness for sess-1
    catalog.listTools({ sessionId: 'sess-1' });
    assert.equal(catalog.snapshot({ sessionId: 'sess-1' }).sessionInventoryStale, false);
    return { version: updated.version, emitted: emitted.length };
  });

  // --- Live stdio MCP server tests ------------------------------------------
  let srv = startServer({ session: 'v7/session-a' });
  try {
    let firstHash;
    await check('mcp.initialize_capability_declaration', async () => {
      const init = await srv.rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'v7-catalog-test', version: '7.0.0' }
      });
      assert.equal(init.error, undefined);
      assert.equal(init.result.serverInfo.name, 'chathand-control-plane');
      assert.equal(init.result.serverInfo.version, '7.0.0');
      assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
      return init.result.capabilities;
    });

    await check('mcp.notification_no_response_and_correlation_preserved', async () => {
      const beforeCount = srv.allIncoming.length;
      srv.notify('notifications/initialized', {});
      srv.notify('notifications/cancelled', { requestId: 99999, reason: 'client_timeout' });
      srv.notify('notifications/tools/list_changed', {});
      srv.notify('notifications/unknown_probe', { foo: 'bar' });

      // Send a normal request right after notifications: only 1 reply should arrive.
      const ping = await srv.rpc('ping', {});
      assert.deepEqual(ping.result, {});
      assert.equal(srv.unsolicited.length, 0, 'notifications must never produce JSON-RPC responses');
      assert.equal(srv.allIncoming.length - beforeCount, 1);

      const status = await srv.callTool('dwb_broker_status');
      assert.equal(status.isError, false);
      assert.ok(status.structured.catalog.unknownNotifications >= 2, 'unknown notifications must be counted');
      return {
        unsolicitedResponses: srv.unsolicited.length,
        unknownNotifications: status.structured.catalog.unknownNotifications
      };
    });

    await check('mcp.backward_compatibility_18_tools_and_list_consistency', async () => {
      const list = await srv.rpc('tools/list', { _meta: { 'openai/session': 'v7/session-a' } });
      assert.equal(list.error, undefined);
      assert.equal(list.result.tools.length, 18);
      firstHash = computeCatalogHash(list.result.tools);

      const resources = await srv.rpc('resources/list', {});
      assert.deepEqual(resources.result, { resources: [] });
      const prompts = await srv.rpc('prompts/list', {});
      assert.deepEqual(prompts.result, { prompts: [] });

      const sessionStatus = await srv.callTool('dwb_session_status', {}, 'v7/session-a');
      assert.equal(sessionStatus.structured.catalog.catalogHash, firstHash);
      assert.equal(sessionStatus.structured.catalog.sessionCatalogHash, firstHash);
      assert.equal(sessionStatus.structured.catalog.sessionInventoryStale, false);
      assert.equal(sessionStatus.structured.catalog.hostCatalogFreshness, 'UNKNOWN');
      return { toolCount: list.result.tools.length, catalogHash: firstHash };
    });

    await check('mcp.session_and_project_isolation_no_internal_error', async () => {
      // Unknown project returns structured PROJECT_NOT_FOUND, never opaque INTERNAL_ERROR
      const badProj = await srv.callTool('workspace.diff', { project: 'nonexistent_project_xyz' }, 'v7/session-b');
      assert.equal(badProj.isError, true);
      assert.equal(badProj.structured.code, 'PROJECT_NOT_FOUND');

      // Session B has not called tools/list yet; session A's hash does not leak to B
      const sessB = await srv.callTool('dwb_session_status', {}, 'v7/session-b');
      assert.equal(sessB.structured.catalog.sessionCatalogHash, null);
      assert.equal(sessB.structured.sessionId, 'v7/session-b');
      return { badProjectCode: badProj.structured.code, sessionBCatalogHash: sessB.structured.catalog.sessionCatalogHash };
    });

    await check('diagnostics.all_12_states_distinguished_live_and_unit', async () => {
      const status = await srv.callTool('dwb_broker_status');
      assert.equal(status.isError, false);
      const diag = status.structured.diagnostics;
      assert.ok(diag && diag.states, 'diagnostics.states must be present');
      for (const stateId of DIAGNOSTIC_STATE_IDS) {
        assert.ok(diag.states[stateId], `missing diagnostic state: ${stateId}`);
        assert.ok(typeof diag.states[stateId].explanation === 'string' && diag.states[stateId].explanation.length > 0);
        assert.ok(typeof diag.states[stateId].recoveryAction === 'string' && diag.states[stateId].recoveryAction.length > 0);
      }
      // Broker ready + tunnel unavailable -> host_catalog_unknown MUST still be UNKNOWN
      assert.equal(diag.states.host_catalog_unknown.active, true);
      assert.equal(diag.states.host_catalog_unknown.status, 'UNKNOWN');
      assert.equal(diag.layers.hostCatalogFreshness, 'UNKNOWN');
      // Project isolation violation from badProj above must be reflected
      assert.equal(diag.states.project_isolation_violation.active, true);

      // Even when tunnel is HTTP 200 ready, unobserved host MUST remain UNKNOWN
      const healthyTunnelUnobservedHost = evaluateDiagnostics({
        brokerReady: true,
        tunnel: { healthFilePresent: true, ready: true, stale: false, httpStatus: 200 },
        catalog: { toolCount: 18, catalogHash: firstHash, catalogVersion: 1, listChanged: false, toolNames: ['a', 'b'] },
        expectedCatalogHash: firstHash,
        observedHostCatalog: null
      });
      assert.equal(healthyTunnelUnobservedHost.states.tunnel_unavailable.active, false);
      assert.equal(healthyTunnelUnobservedHost.states.host_catalog_unknown.active, true);
      assert.equal(healthyTunnelUnobservedHost.states.host_catalog_unknown.status, 'UNKNOWN');
      assert.equal(healthyTunnelUnobservedHost.layers.hostCatalogFreshness, 'UNKNOWN');

      // When host catalog IS observed and missing a tool -> host_catalog_stale = true, host_catalog_unknown = false
      const staleHost = evaluateDiagnostics({
        brokerReady: true,
        tunnel: { healthFilePresent: true, ready: true, stale: false, httpStatus: 200 },
        catalog: { toolCount: 2, catalogHash: firstHash, catalogVersion: 1, listChanged: false, toolNames: ['a', 'b'] },
        expectedCatalogHash: firstHash,
        observedHostCatalog: { toolNames: ['a'] }
      });
      assert.equal(staleHost.states.host_catalog_unknown.active, false);
      assert.equal(staleHost.states.host_catalog_stale.active, true);
      assert.equal(staleHost.layers.hostCatalogFreshness, 'STALE');

      // Agent routing failure + registry stale + approval blocked
      const degraded = evaluateDiagnostics({
        brokerReady: true,
        tunnel: { healthFilePresent: true, ready: true, stale: false, httpStatus: 200 },
        catalog: { toolCount: 2, catalogHash: 'hash-old', catalogVersion: 1, listChanged: false, sessionInventoryStale: true, toolNames: ['a', 'b'] },
        expectedCatalogHash: 'hash-new',
        approvalsPending: 3,
        routing: { ok: false, errors: ['MANIFEST_BAD'] }
      });
      assert.equal(degraded.states.registry_stale.active, true);
      assert.equal(degraded.states.session_inventory_stale.active, true);
      assert.equal(degraded.states.approval_blocked.active, true);
      assert.equal(degraded.states.agent_routing_failure.active, true);
      return { totalStates: DIAGNOSTIC_STATE_IDS.length };
    });

    await check('mcp.jobs_tools_exposure_honesty_14_vs_18_regression', async () => {
      // Exact regression test for the 14-vs-18 ChatGPT mismatch:
      // 1. Before session-c calls tools/list, Broker must NOT claim tools were listed or host-callable.
      const beforeBroker = await srv.callTool('dwb_broker_status', {}, 'v7/session-c');
      assert.equal(beforeBroker.isError, false);
      assert.equal(beforeBroker.structured.sessionListedTools, null, 'sessionListedTools must be null before tools/list');
      assert.equal(beforeBroker.structured.hostCallableExposure.status, 'UNKNOWN');
      assert.equal(beforeBroker.structured.diagnostics.jobsToolsExposure['jobs.list'].serverRegistered, true);
      assert.equal(beforeBroker.structured.diagnostics.jobsToolsExposure['jobs.list'].sessionListed, null);
      assert.equal(beforeBroker.structured.diagnostics.jobsToolsExposure['jobs.list'].sessionVerifiedCallable, false);
      assert.equal(beforeBroker.structured.diagnostics.jobsToolsExposure['jobs.list'].hostCallable, 'UNKNOWN');

      // 2. Call tools/list for session-c and verify all 4 jobs.* tools have valid MCP schemas.
      const listC = await srv.rpc('tools/list', { _meta: { 'openai/session': 'v7/session-c' } });
      const byName = new Map(listC.result.tools.map((t) => [t.name, t]));
      for (const name of ['jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result']) {
        assert.ok(byName.has(name), `missing tool: ${name}`);
        assert.equal(byName.get(name).inputSchema.type, 'object');
        assert.equal(byName.get(name).inputSchema.additionalProperties, false);
      }

      // 3. After tools/list, sessionListedTools has 18 tools, but hostCallableExposure is STILL UNKNOWN
      //    and jobs.list is NOT yet marked sessionVerifiedCallable until actually invoked!
      const afterList = await srv.callTool('dwb_broker_status', {}, 'v7/session-c');
      assert.equal(afterList.structured.sessionListedTools.length, 18);
      assert.equal(afterList.structured.diagnostics.jobsToolsExposure['jobs.list'].sessionListed, true);
      assert.equal(afterList.structured.diagnostics.jobsToolsExposure['jobs.list'].sessionVerifiedCallable, false);
      assert.equal(afterList.structured.hostCallableExposure.status, 'UNKNOWN');

      // 4. Invoke jobs.list + negative cases on jobs.wait / jobs.get_result / jobs.ack_result
      const listed = await srv.callTool('jobs.list', { project: 'eims' }, 'v7/session-c');
      assert.equal(listed.isError, false);
      const unknownWait = await srv.callTool('jobs.wait', { project: 'eims', jobId: '00000000-0000-0000-0000-000000000000', timeoutMs: 1000 }, 'v7/session-c');
      assert.equal(unknownWait.isError, true);
      assert.equal(unknownWait.structured.code, 'JOB_NOT_FOUND');
      const unknownGet = await srv.callTool('jobs.get_result', { project: 'eims', jobId: '00000000-0000-0000-0000-000000000000' }, 'v7/session-c');
      assert.equal(unknownGet.isError, true);
      assert.equal(unknownGet.structured.code, 'JOB_NOT_FOUND');
      const unknownAck = await srv.callTool('jobs.ack_result', { project: 'eims', jobId: '00000000-0000-0000-0000-000000000000' }, 'v7/session-c');
      assert.equal(unknownAck.isError, true);
      assert.equal(unknownAck.structured.code, 'JOB_NOT_FOUND');

      // 5. After actual invocation, sessionVerifiedCallable flips true ONLY for invoked tools,
      //    while hostCallable remains UNKNOWN (local stdio invocation != ChatGPT host invocation).
      const afterInvoke = await srv.callTool('dwb_broker_status', {}, 'v7/session-c');
      for (const name of ['jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result']) {
        assert.equal(afterInvoke.structured.diagnostics.jobsToolsExposure[name].sessionVerifiedCallable, true);
        assert.equal(afterInvoke.structured.diagnostics.jobsToolsExposure[name].hostCallable, 'UNKNOWN');
      }
      // Audit log must record mcp.tools_list_served
      const auditFiles = fs.readdirSync(path.join(STATE, 'audit')).filter((f) => f.endsWith('.jsonl'));
      const auditText = auditFiles.map((f) => fs.readFileSync(path.join(STATE, 'audit', f), 'utf8')).join('\n');
      assert.ok(auditText.includes('"event":"mcp.tools_list_served"'), 'mcp.tools_list_served must be audited');
      return { verifiedLocally: ['jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result'], hostCallable: 'UNKNOWN' };
    });

    await srv.stop();

    // Restart server and confirm deterministic catalog hash & capabilities
    srv = startServer({ session: 'v7/session-restart' });
    await check('mcp.restart_behavior_consistent', async () => {
      const init = await srv.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v7-restart', version: '7.0.0' } });
      assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
      const list = await srv.rpc('tools/list', { _meta: { 'openai/session': 'v7/session-restart' } });
      assert.equal(computeCatalogHash(list.result.tools), firstHash);
      return { hashMatchedAfterRestart: true };
    });
  } finally {
    await srv.stop();
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* noop */ }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, JSON.stringify({
    suite: 'v7-mcp-catalog-acceptance',
    ts: new Date().toISOString(),
    summary: { passed, failed, total: results.length },
    results
  }, null, 2) + '\n', 'utf8');

  console.log(`\n${passed} passed, ${failed} failed\nEvidence: ${EVIDENCE}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
