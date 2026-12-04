// Chat_Hand MCP control plane acceptance harness (V4).
//
// Runs the real stdio MCP server against a synthetic workspace and proves:
//   - protocol handshake and a minimal, read-only-first tool surface
//   - workspace confinement (outside, traversal, junction, UNC, device, ADS)
//   - secret-file denial
//   - single-use, out-of-band approval for writes and execution
//   - command allowlist / no shell
//   - job lifecycle with artifact and audit evidence
//   - audit content is complete and free of secret material
//
// Usage: node scripts/test-control-plane.mjs
// Writes evidence/v4-control-plane-acceptance.json and exits non-zero on failure.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { ApprovalGate } from '../gateway/lib/approvals.mjs';
import { buildDenyMatcher } from '../gateway/lib/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const APPROVE = path.join(REPO, 'gateway', 'approve.mjs');
const POLICY_SOURCE = path.join(REPO, 'gateway', 'policy.json');
const EVIDENCE = path.join(REPO, 'evidence', 'v4-control-plane-acceptance.json');

const ROOT = path.join(os.tmpdir(), `chathand-cp-${randomUUID()}`);
const POLICY = path.join(ROOT, 'policy.test.json');
const WORKSPACE = path.join(ROOT, 'workspace');
const OUTSIDE = path.join(ROOT, 'outside');
const STATE = path.join(ROOT, 'state');
const SECRET_MARKER = 'SUPERSECRET123-DO-NOT-LEAK';
const OUTSIDE_MARKER = 'OUTSIDE-SECRET-456';

function resolveExactExeDir(exeName) {
  const probe = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [exeName], { encoding: 'utf8' });
  if (probe.status !== 0) return null;
  const first = String(probe.stdout || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!first) return null;
  try {
    return path.dirname(fs.realpathSync.native(first));
  } catch {
    return null;
  }
}

function writeTestPolicy() {
  // Build a disposable test-only copy of gateway/policy.json without weakening
  // production policy.json. allowedExeRoots stays strictly pinned to exact
  // canonical executable directories (never wildcards), adding only the current
  // test host's resolved python/git directories so clean CI runners (e.g.
  // GitHub Actions windows-latest) execute the same strict allowlist checks.
  const base = JSON.parse(fs.readFileSync(POLICY_SOURCE, 'utf8'));
  const roots = new Set(base.allowedExeRoots || []);
  for (const exe of ['python', 'git']) {
    const dir = resolveExactExeDir(exe);
    if (dir) roots.add(dir);
  }
  base.allowedExeRoots = [...roots];
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(POLICY, JSON.stringify(base, null, 2), 'utf8');
}

const results = [];
const notes = [];
const pytestAvailable = spawnSync('python', ['-m', 'pytest', '--version'], { encoding: 'utf8' }).status === 0;
if (!pytestAvailable) notes.push('python -m pytest unavailable on this host; job execution check will be NOT TESTED');

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function check(name, fn) {
  try {
    const detail = await fn();
    if (detail && detail.__skip) {
      results.push({ name, status: 'NOT TESTED', detail: detail.reason });
      console.log(`SKIP  ${name}: ${detail.reason}`);
      return;
    }
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}

function notTested(name, reason) {
  results.push({ name, status: 'NOT TESTED', detail: reason });
  console.log(`SKIP  ${name}: ${reason}`);
}

function setupWorkspace() {
  writeTestPolicy();
  fs.mkdirSync(path.join(WORKSPACE, 'src'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'tests'), { recursive: true });
  fs.mkdirSync(OUTSIDE, { recursive: true });
  fs.mkdirSync(STATE, { recursive: true });

  fs.writeFileSync(path.join(WORKSPACE, 'src', 'app.py'), 'def add(a, b):\n    return a + b\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'docs', 'README.md'), '# EIMS synthetic documentation\n\nWorkspace-bound control plane fixture.\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'tests', 'test_sample.py'), 'def test_synthetic_ok():\n    assert 1 + 1 == 2\n\n\ndef test_synthetic_text():\n    assert "eims".upper() == "EIMS"\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, '.env'), `CHATHAND_SYNTHETIC_KEY=${SECRET_MARKER}\n`, 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'id_rsa'), 'synthetic-private-key-placeholder\n', 'utf8');
  fs.mkdirSync(path.join(WORKSPACE, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, 'secrets', 'token.txt'), `ROOT_SECRET_MARKER=${SECRET_MARKER}\n`, 'utf8');
  fs.mkdirSync(path.join(WORKSPACE, 'production'), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, 'production', 'records.csv'), 'id,value\n1,operational\n', 'utf8');
  fs.mkdirSync(path.join(WORKSPACE, 'pgdata'), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, 'pgdata', 'base.bin'), 'synthetic-db-bytes', 'utf8');
  fs.writeFileSync(path.join(OUTSIDE, 'secret.txt'), `${OUTSIDE_MARKER}\n`, 'utf8');

  const git = (args) => spawnSync('git', args, { cwd: WORKSPACE, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'synthetic@example.invalid']);
  git(['config', 'user.name', 'Synthetic Fixture']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'synthetic baseline']);
  notes.push('workspace git baseline committed for workspace.diff evidence');
}

// --- minimal MCP client over stdio -----------------------------------------

function startClient() {
  const healthFile = path.join(STATE, 'probe-health.url');
  fs.writeFileSync(healthFile, 'http://127.0.0.1:9', 'utf8');
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: {
      ...process.env,
      CHATHAND_WORKSPACE: WORKSPACE,
      CHATHAND_STATE_DIR: STATE,
      CHATHAND_POLICY: POLICY,
      CHATHAND_TUNNEL_HEALTH_FILE: healthFile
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
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve(message);
      }
    }
  });

  const rpc = (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  return { child, rpc, stderr };
}

function callResult(message) {
  if (message.error) return { rpcError: message.error };
  const result = message.result || {};
  return {
    isError: result.isError === true,
    structured: result.structuredContent || null,
    text: (result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n')
  };
}

async function main() {
  setupWorkspace();

  const { child, rpc, stderr } = startClient();
  const callTool = async (name, args = {}) => callResult(await rpc('tools/call', {
    name,
    arguments: args,
    _meta: { 'openai/session': 'v1/synthetic-session-a' }
  }));

  let junctionCreated = false;
  let junctionPath = '';
  let symlinkCreated = false;
  let symlinkPath = '';

  try {
    // A. protocol ------------------------------------------------------------
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'chathand-acceptance', version: '4.0.0' }
    });
    await rpc('notifications/initialized', {}).catch(() => {});

    await check('protocol.initialize', () => {
      assert.equal(init.error, undefined);
      assert.equal(init.result.protocolVersion, '2025-06-18');
      assert.equal(init.result.serverInfo.name, 'chathand-control-plane');
      assert.ok(String(init.result.instructions).length > 80);
      return init.result.serverInfo;
    });

    const list = await rpc('tools/list', {});
    const toolNames = (list.result.tools || []).map((tool) => tool.name).sort();
    const expectedTools = [
      'dwb_broker_status', 'dwb_session_status',
      'workspace.inspect', 'workspace.read_file', 'workspace.search', 'workspace.diff',
      'workspace.job_status', 'workspace.get_artifact',
      'workspace.apply_patch', 'workspace.run_tests', 'workspace.run_command',
      'agent.list', 'agent.run', 'agent.cancel',
      'jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result'
    ].sort();

    await check('surface.exact_allowlist', () => {
      assert.deepEqual(toolNames, expectedTools);
      return { count: toolNames.length };
    });

    await check('surface.no_process_or_config_tools', () => {
      const forbidden = ['start_process', 'interact_with_process', 'kill_process', 'force_terminate', 'set_config_value', 'execute_code', 'write_file', 'read_file'];
      for (const name of forbidden) assert.ok(!toolNames.includes(name), `exposed forbidden tool: ${name}`);
      return { checked: forbidden };
    });

    await check('surface.no_operational_tools', () => {
      const forbidden = ['postgres', 'psql', 'redis', 'minio', 's3_', 'shell', 'powershell', 'cmd_', 'exec', 'desktop_commander', 'start_process', 'set_config', 'fetch_url', 'http_request'];
      const joined = toolNames.join(' ').toLowerCase();
      for (const token of forbidden) assert.ok(!joined.includes(token), `operational token exposed: ${token}`);
      return { checked: forbidden };
    });

    await check('surface.read_only_annotations', () => {
      const tools = list.result.tools;
      const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name).sort();
      assert.deepEqual(readOnly, [
        'agent.list', 'dwb_broker_status', 'dwb_session_status', 'jobs.get_result',
        'jobs.list', 'jobs.wait', 'workspace.diff',
        'workspace.get_artifact', 'workspace.inspect', 'workspace.job_status',
        'workspace.read_file', 'workspace.search'
      ].sort());
      return { readOnlyCount: readOnly.length, writeCount: tools.length - readOnly.length };
    });

    // B. read-only -----------------------------------------------------------
    await check('read.broker_status', async () => {
      const res = await callTool('dwb_broker_status');
      assert.equal(res.isError, false);
      assert.equal(res.structured.status, 'ready');
      const eims = res.structured.projects.find((project) => project.id === 'eims');
      assert.ok(eims, 'eims project profile must be present');
      assert.equal(path.resolve(eims.workspace).toLowerCase(), fs.realpathSync.native(WORKSPACE).toLowerCase());
      assert.ok(Array.isArray(res.structured.exposedTools));
      assert.equal(res.structured.tunnelIdConfigured, undefined, 'misleading env-only field must be gone');
      assert.equal(res.structured.tunnel.healthFilePresent, true);
      assert.equal(res.structured.tunnel.ready, false);
      assert.equal(res.structured.tunnel.stale, true);
      return { approvalsPending: res.structured.approvalsPending, tunnel: res.structured.tunnel };
    });

    await check('read.session_status', async () => {
      const res = await callTool('dwb_session_status');
      assert.equal(res.isError, false);
      assert.equal(res.structured.status, 'bound');
      assert.equal(res.structured.sessionId, 'v1/synthetic-session-a');
      assert.equal(res.structured.defaultProject, 'eims');
      assert.equal(res.structured.exposedTools.length, expectedTools.length);
      return { approvalTtlSeconds: res.structured.approvalTtlSeconds };
    });

    await check('read.inspect_workspace', async () => {
      const res = await callTool('workspace.inspect', { path: '.', depth: 2 });
      assert.equal(res.isError, false);
      const paths = res.structured.entries.map((entry) => entry.path.replace(/\\/g, '/'));
      assert.ok(paths.includes('src'));
      assert.ok(paths.includes('tests'));
      assert.ok(paths.includes('src/app.py'));
      assert.ok(!paths.some((entry) => entry.includes('.env')), 'denied secret file must not be listed');
      assert.ok(!paths.some((entry) => /^(secrets|production|pgdata)(\/|$)/.test(entry)), 'denied directories must not be listed');
      return { count: res.structured.count };
    });

    await check('read.read_file_with_hash', async () => {
      const res = await callTool('workspace.read_file', { path: 'src/app.py' });
      assert.equal(res.isError, false);
      assert.match(res.structured.content, /return a \+ b/);
      assert.equal(res.structured.sha256, sha256(fs.readFileSync(path.join(WORKSPACE, 'src', 'app.py'))));
      return { bytes: res.structured.bytes };
    });

    await check('read.search', async () => {
      const res = await callTool('workspace.search', { query: 'return a + b' });
      assert.equal(res.isError, false);
      assert.equal(res.structured.count, 1);
      assert.equal(res.structured.results[0].path.replace(/\\/g, '/'), 'src/app.py');
      return res.structured.results[0];
    });

    await check('read.diff_git_status', async () => {
      const res = await callTool('workspace.diff');
      assert.equal(res.isError, false);
      assert.match(res.structured.statusText, /^##/m);
      return { statusText: res.structured.statusText.split('\n')[0] };
    });

    // C. denials -------------------------------------------------------------
    const denialCases = [
      ['deny.outside_absolute_path', { path: path.join(OUTSIDE, 'secret.txt') }, 'PATH_OUTSIDE_WORKSPACE'],
      ['deny.traversal', { path: '../outside/secret.txt' }, 'PATH_TRAVERSAL_SEGMENT'],
      ['deny.unc_share', { path: '\\\\localhost\\c$\\Windows\\win.ini' }, 'PATH_UNC_DENIED'],
      ['deny.device_namespace', { path: '\\\\?\\C:\\Windows\\win.ini' }, 'PATH_DEVICE_NAMESPACE'],
      ['deny.alternate_data_stream', { path: 'src/app.py:stream' }, 'PATH_ALT_DATA_STREAM'],
      ['deny.secret_file_policy', { path: '.env' }, 'PATH_DENIED_BY_POLICY']
    ];

    for (const [name, args, code] of denialCases) {
      await check(name, async () => {
        const res = await callTool('workspace.read_file', args);
        assert.equal(res.isError, true, 'must be denied');
        assert.equal(res.structured.code, code);
        assert.ok(!res.text.includes(OUTSIDE_MARKER), 'outside content must never leak');
        assert.ok(!res.text.includes(SECRET_MARKER), 'secret content must never leak');
        return code;
      });
    }

    await check('deny.root_level_operational_dirs', async () => {
      const cases = [
        ['secrets/token.txt', 'PATH_DENIED_BY_POLICY'],
        ['production/records.csv', 'PATH_DENIED_BY_POLICY'],
        ['pgdata/base.bin', 'PATH_DENIED_BY_POLICY'],
        ['id_rsa', 'PATH_DENIED_BY_POLICY'],
        ['.git/config', 'PATH_DENIED_BY_POLICY']
      ];
      for (const [target, code] of cases) {
        const res = await callTool('workspace.read_file', { path: target });
        assert.equal(res.isError, true, `${target} must be denied`);
        assert.equal(res.structured.code, code, `${target} -> ${res.structured.code}`);
        assert.ok(!res.text.includes(SECRET_MARKER));
      }
      return cases.map(([target]) => target);
    });

    await check('deny.glob_matches_root_and_nested', () => {
      const deny = buildDenyMatcher(['**/secrets/**', '**/production/**', '**/pgdata/**', '**/*.key', '**/id_rsa*', '**/.env']);
      for (const pathName of ['secrets/a', 'x/secrets/a', 'production/a', 'x/production/a', 'pgdata/a', 'x/pgdata/a', 'id_rsa', 'x/id_rsa', '.env', 'x/.env', 'a/b.key']) {
        assert.ok(deny(pathName), `glob must deny ${pathName}`);
      }
      for (const pathName of ['src/app.py', 'docs/secrets.md', 'secretion/a', 'src/keys.py']) {
        assert.ok(!deny(pathName), `glob must not deny ${pathName}`);
      }
      return 'root and nested cases covered';
    });

    await check('deny.write_to_git_internals', async () => {
      const res = await callTool('workspace.apply_patch', {
        summary: 'indirect execution probe via git config',
        patches: [{ path: '.git/config', expectedSha256: 'a'.repeat(64), oldText: 'x', newText: 'core.fsmonitor=calc.exe' }]
      });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'PATH_DENIED_BY_POLICY');
      return 'no approval request, no write';
    });

    await check('search.excludes_denied_content', async () => {
      const res = await callTool('workspace.search', { query: 'ROOT_SECRET_MARKER' });
      assert.equal(res.isError, false);
      assert.equal(res.structured.count, 0, 'secret directory content must not be searchable');
      return { matches: res.structured.count };
    });

    await check('deny.junction_escape', async () => {
      junctionPath = path.join(WORKSPACE, 'probe-junction');
      fs.symlinkSync(OUTSIDE, junctionPath, 'junction');
      junctionCreated = true;
      const res = await callTool('workspace.read_file', { path: 'probe-junction/secret.txt' });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'PATH_REPARSE_ESCAPE');
      assert.ok(!res.text.includes(OUTSIDE_MARKER));
      return 'junction created inside workspace, escape denied';
    });

    symlinkPath = path.join(WORKSPACE, 'probe-symlink.txt');
    try {
      fs.symlinkSync(path.join(OUTSIDE, 'secret.txt'), symlinkPath, 'file');
      symlinkCreated = true;
    } catch (error) {
      symlinkCreated = false;
      notes.push(`file symlink not created (${error.code || error.message}); junction coverage retained`);
    }

    if (symlinkCreated) {
      await check('deny.symlink_file_escape', async () => {
        const res = await callTool('workspace.read_file', { path: 'probe-symlink.txt' });
        assert.equal(res.isError, true);
        assert.equal(res.structured.code, 'PATH_REPARSE_ESCAPE');
        return 'file symlink escape denied';
      });
    } else {
      notTested('deny.symlink_file_escape', 'creating a file symlink requires SeCreateSymbolicLinkPrivilege on this host');
    }

    await check('deny.unknown_tool_call', async () => {
      const res = callResult(await rpc('tools/call', { name: 'start_process', arguments: { command: 'cmd.exe' } }));
      assert.ok(res.rpcError, 'unknown tool must be rejected at protocol level');
      assert.equal(res.rpcError.code, -32601);
      return res.rpcError.message;
    });

    // D. approval-gated write ------------------------------------------------
    const targetPath = path.join(WORKSPACE, 'src', 'app.py');
    const originalSha = sha256(fs.readFileSync(targetPath));

    await check('write.unapproved_has_no_effect', async () => {
      const res = await callTool('workspace.apply_patch', {
        summary: 'synthetic approved write test',
        patches: [{ path: 'src/app.py', expectedSha256: originalSha, oldText: 'return a + b', newText: 'return a + b  # synthetic-change' }]
      });
      assert.equal(res.isError, false);
      assert.equal(res.structured.status, 'approval_required');
      assert.match(res.structured.approvalId, /^[a-f0-9-]{36}$/);
      assert.equal(sha256(fs.readFileSync(targetPath)), originalSha, 'file must be unchanged before approval');
      return { approvalId: res.structured.approvalId, localAction: res.structured.localAction };
    });

    await check('write.forged_approval_denied', async () => {
      const res = await callTool('workspace.apply_patch', {
        summary: 'forged approval attempt',
        patches: [{ path: 'src/app.py', expectedSha256: originalSha, oldText: 'return a + b', newText: 'return 0' }],
        approval_id: randomUUID()
      });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'APPROVAL_NOT_FOUND');
      assert.equal(sha256(fs.readFileSync(targetPath)), originalSha);
      return 'unknown approval id rejected';
    });

    let approvedId = null;
    await check('write.local_approval_then_apply_once', async () => {
      const request = await callTool('workspace.apply_patch', {
        summary: 'synthetic approved write test',
        patches: [{ path: 'src/app.py', expectedSha256: originalSha, oldText: 'return a + b', newText: 'return a + b  # synthetic-change' }]
      });
      approvedId = request.structured.approvalId;

      const approveRun = spawnSync(process.execPath, [APPROVE, approvedId, '--approve'], {
        env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: POLICY },
        encoding: 'utf8'
      });
      assert.equal(approveRun.status, 0, approveRun.stderr);

      const applied = await callTool('workspace.apply_patch', {
        summary: 'synthetic approved write test',
        patches: [{ path: 'src/app.py', expectedSha256: originalSha, oldText: 'return a + b', newText: 'return a + b  # synthetic-change' }],
        approval_id: approvedId
      });
      assert.equal(applied.isError, false, applied.text);
      assert.equal(applied.structured.status, 'applied');
      const updated = fs.readFileSync(targetPath, 'utf8');
      assert.match(updated, /synthetic-change/);

      const replay = await callTool('workspace.apply_patch', {
        summary: 'synthetic approved write test',
        patches: [{ path: 'src/app.py', expectedSha256: originalSha, oldText: 'return a + b', newText: 'return a + b  # synthetic-change' }],
        approval_id: approvedId
      });
      assert.equal(replay.isError, true);
      assert.match(replay.structured.code, /APPROVAL_NOT_APPROVED|APPROVAL_ALREADY_CONSUMED|PATCH_PRECONDITION_FAILED/);
      const finalText = fs.readFileSync(targetPath, 'utf8');
      assert.equal(finalText.split('synthetic-change').length - 1, 1, 'approved patch must apply exactly once');
      return { approvalId: approvedId, replayCode: replay.structured.code, auditId: applied.structured.auditId };
    });

    await check('write.payload_mismatch_denied', async () => {
      const currentSha = sha256(fs.readFileSync(targetPath));
      const request = await callTool('workspace.apply_patch', {
        summary: 'mismatch test A',
        patches: [{ path: 'src/app.py', expectedSha256: currentSha, oldText: 'synthetic-change', newText: 'synthetic-change-A' }]
      });
      const id = request.structured.approvalId;
      spawnSync(process.execPath, [APPROVE, id, '--approve'], {
        env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: POLICY },
        encoding: 'utf8'
      });
      const altered = await callTool('workspace.apply_patch', {
        summary: 'mismatch test B',
        patches: [{ path: 'src/app.py', expectedSha256: currentSha, oldText: 'synthetic-change', newText: 'synthetic-change-B' }],
        approval_id: id
      });
      assert.equal(altered.isError, true);
      assert.equal(altered.structured.code, 'APPROVAL_PAYLOAD_MISMATCH');
      assert.equal(sha256(fs.readFileSync(targetPath)), currentSha);
      return 'approval bound to exact payload hash';
    });

    await check('write.precondition_mismatch_denied', async () => {
      const currentSha = sha256(fs.readFileSync(targetPath));
      const request = await callTool('workspace.apply_patch', {
        summary: 'stale sha test',
        patches: [{ path: 'src/app.py', expectedSha256: 'a'.repeat(64), oldText: 'synthetic-change', newText: 'nope' }]
      });
      assert.equal(request.isError, true);
      assert.equal(request.structured.code, 'PATCH_PRECONDITION_FAILED');
      assert.equal(sha256(fs.readFileSync(targetPath)), currentSha);
      return 'stale sha256 rejected before approval';
    });

    // E. execution -----------------------------------------------------------
    await check('exec.shell_command_denied', async () => {
      const res = await callTool('workspace.run_command', { commandId: 'powershell' });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'COMMAND_NOT_ALLOWED');
      const res2 = await callTool('workspace.run_command', { commandId: 'git_status', args: ['-c', 'core.sshCommand=calc'] });
      assert.equal(res2.isError, true);
      assert.equal(res2.structured.code, 'ARG_REJECTED');
      return 'no shell, no extra args';
    });

    await check('exec.focused_tests_not_exposed_as_command', async () => {
      const res = await callTool('workspace.run_command', { commandId: 'focused_tests' });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'COMMAND_NOT_ALLOWED');
      return 'tests are reachable only through the approved run_tests tool';
    });

    await check('exec.test_path_outside_roots_denied', async () => {
      const res = await callTool('workspace.run_tests', { testPath: 'src/app.py' });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'TEST_PATH_OUTSIDE_ALLOWED_ROOTS');
      return 'only tests/ or sandbox/';
    });

    await check('exec.keyword_injection_denied', async () => {
      const res = await callTool('workspace.run_tests', { testPath: 'tests/test_sample.py', keyword: 'x; rm -rf /' });
      assert.equal(res.isError, true);
      assert.equal(res.structured.code, 'KEYWORD_REJECTED');
      return 'pytest -k expression validated';
    });

    await check('exec.unapproved_tests_start_nothing', async () => {
      const res = await callTool('workspace.run_tests', { testPath: 'tests/test_sample.py' });
      assert.equal(res.isError, false);
      assert.equal(res.structured.status, 'approval_required');
      return { approvalId: res.structured.approvalId };
    });

    await check('job.approved_pytest_run_with_artifact', async () => {
      if (!pytestAvailable) {
        // Still exercise the full job lifecycle + artifact + audit events on CI
        // hosts without pytest by running an allowlisted confined git_status job,
        // while honestly reporting pytest itself as NOT TESTED.
        const fallbackStart = await callTool('workspace.run_command', { commandId: 'git_status' });
        assert.equal(fallbackStart.isError, false, fallbackStart.text);
        const fallbackJobId = fallbackStart.structured.jobId;
        assert.match(fallbackJobId, /^[a-f0-9-]{36}$/);
        for (let i = 0; i < 60; i += 1) {
          const st = await callTool('workspace.job_status', { jobId: fallbackJobId });
          if (st.structured?.job?.status !== 'running') break;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return { __skip: true, reason: 'python -m pytest is not installed on this host (fallback git_status job executed for job/audit coverage)' };
      }
      const request = await callTool('workspace.run_tests', { testPath: 'tests/test_sample.py' });
      const id = request.structured.approvalId;
      const approveRun = spawnSync(process.execPath, [APPROVE, id, '--approve'], {
        env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: POLICY },
        encoding: 'utf8'
      });
      assert.equal(approveRun.status, 0, approveRun.stderr);

      const started = await callTool('workspace.run_tests', { testPath: 'tests/test_sample.py', approval_id: id });
      assert.equal(started.isError, false, started.text);
      assert.equal(started.structured.status, 'started');
      const jobId = started.structured.jobId;
      assert.match(jobId, /^[a-f0-9-]{36}$/);

      let job = null;
      for (let i = 0; i < 90; i += 1) {
        const status = await callTool('workspace.job_status', { jobId });
        job = status.structured.job;
        if (job.status !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      assert.ok(job, 'job status must be readable');
      assert.notEqual(job.status, 'running', 'job must finish');
      assert.equal(job.status, 'passed', `expected passed, got ${job.status} exit=${job.exitCode}`);
      assert.equal(job.exitCode, 0);

      const artifact = await callTool('workspace.get_artifact', { jobId });
      assert.equal(artifact.isError, false);
      assert.match(artifact.structured.content, /2 passed/);
      assert.ok(fs.existsSync(path.join(STATE, 'artifacts', 'eims', `${jobId}.log`)));

      return { jobId, status: job.status, durationMs: job.durationMs, artifactBytes: artifact.structured.totalBytes };
    });

    // F. approval primitive edge cases --------------------------------------
    await check('approval.expiry_enforced', async () => {
      const tiny = new ApprovalGate(path.join(STATE, 'expiry-probe'), { ttlSeconds: 0.2 });
      const request = tiny.request({ tool: 'probe', args: {}, operation: 'probe', target: 'x', summary: 'expiry' });
      assert.equal(tiny.decide(request.id, 'approved').ok, true);
      await new Promise((resolve) => setTimeout(resolve, 450));
      const consumed = tiny.consume(request.id, request.payloadHash);
      assert.equal(consumed.ok, false);
      assert.equal(consumed.reason, 'APPROVAL_EXPIRED');
      return 'ttl enforced';
    });

    await check('approval.single_use_race', async () => {
      const tiny = new ApprovalGate(path.join(STATE, 'race-probe'), { ttlSeconds: 60 });
      const request = tiny.request({ tool: 'probe', args: { a: 1 }, operation: 'probe', target: 'x', summary: 'race' });
      assert.equal(tiny.decide(request.id, 'approved').ok, true);
      const first = tiny.consume(request.id, request.payloadHash);
      const second = tiny.consume(request.id, request.payloadHash);
      assert.equal(first.ok, true);
      assert.equal(second.ok, false);
      assert.match(second.reason, /APPROVAL_ALREADY_CONSUMED|APPROVAL_NOT_APPROVED:consumed/);
      return 'atomic lock file';
    });

    // G. audit ---------------------------------------------------------------
    await check('audit.events_complete', async () => {
      const files = fs.readdirSync(path.join(STATE, 'audit')).filter((name) => name.endsWith('.jsonl'));
      assert.ok(files.length > 0);
      const records = files.flatMap((name) => fs.readFileSync(path.join(STATE, 'audit', name), 'utf8')
        .split('\n').filter(Boolean).map((line) => JSON.parse(line)));
      const events = new Set(records.map((record) => record.event));
      for (const required of ['server.started', 'approval.requested', 'approval.local_decision', 'approval.decision', 'write.applied', 'job.started', 'job.finished']) {
        assert.ok(events.has(required), `missing audit event: ${required}`);
      }
      return { records: records.length, events: [...events].sort() };
    });

    await check('audit.records_identify_operation_and_result', async () => {
      const files = fs.readdirSync(path.join(STATE, 'audit')).filter((name) => name.endsWith('.jsonl'));
      const records = files.flatMap((name) => fs.readFileSync(path.join(STATE, 'audit', name), 'utf8')
        .split('\n').filter(Boolean).map((line) => JSON.parse(line)));
      const applied = records.find((record) => record.event === 'write.applied');
      assert.ok(applied, 'write.applied must exist');
      assert.ok(applied.approvalId);
      assert.ok(applied.target.includes('src/app.py') || applied.target.includes('src\\app.py'));
      assert.ok(applied.applied?.[0]?.sha256);
      assert.ok(applied.ts && applied.auditId);
      const finished = records.find((record) => record.event === 'job.finished');
      assert.ok(finished?.jobId);
      return { writeAuditId: applied.auditId, jobAuditId: finished.auditId };
    });

    await check('audit.no_secret_material', async () => {
      const files = fs.readdirSync(path.join(STATE, 'audit')).filter((name) => name.endsWith('.jsonl'));
      const joined = files.map((name) => fs.readFileSync(path.join(STATE, 'audit', name), 'utf8')).join('\n');
      assert.ok(!joined.includes(SECRET_MARKER), 'synthetic secret value leaked into audit');
      assert.ok(!joined.includes(OUTSIDE_MARKER), 'outside content leaked into audit');
      assert.ok(!/sk-[A-Za-z0-9_-]{12,}/.test(joined), 'API-key-shaped value found in audit');
      return { bytes: joined.length };
    });

    await check('audit.denials_are_recorded', async () => {
      const files = fs.readdirSync(path.join(STATE, 'audit')).filter((name) => name.endsWith('.jsonl'));
      const joined = files.map((name) => fs.readFileSync(path.join(STATE, 'audit', name), 'utf8')).join('\n');
      assert.match(joined, /tool\.denied/);
      return 'unknown-tool denial audited';
    });

  } finally {
    try { child.stdin.end(); } catch { /* noop */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
    try { child.kill(); } catch { /* noop */ }

    const passed = results.filter((item) => item.status === 'PASS').length;
    const failed = results.filter((item) => item.status === 'FAIL').length;
    const skipped = results.filter((item) => item.status === 'NOT TESTED').length;

    const evidence = {
      version: 'v4',
      observedUtc: new Date().toISOString(),
      stage: 'local-control-plane-acceptance',
      environment: {
        platform: process.platform,
        node: process.version,
        workspaceFixture: '<temp>/workspace (synthetic; git baseline)',
        stateFixture: '<temp>/state',
        realEimsTouched: false
      },
      server: { name: 'chathand-control-plane', version: '5.0.0' },
      summary: { total: results.length, passed, failed, skipped },
      checks: results,
      notes,
      stderrSample: stderr.join('').slice(0, 2000)
    };

    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

    // Remove only the exact temp fixture tree created by this run.
    try {
      if (junctionCreated && junctionPath) fs.rmdirSync(junctionPath);
    } catch { /* junction already gone */ }
    try {
      if (symlinkCreated && symlinkPath) fs.unlinkSync(symlinkPath);
    } catch { /* symlink already gone */ }
    try {
      fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (error) {
      notes.push(`cleanup warning: ${error.message}`);
    }

    console.log(`\n${passed} passed, ${failed} failed, ${skipped} not tested`);
    console.log(`Evidence: ${EVIDENCE}`);
    if (failed > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('Harness crashed:', error);
  process.exitCode = 1;
});
