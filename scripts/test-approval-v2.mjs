// Chat_HAND v7 — Approval V2, Read-Only Confinement & Writer Trust Grant Tests (Section 7.2).
//
// Covers all 20 required security & approval scenarios:
//   - Confined read-only execution without repeated manual approval (+ reversible kill switch)
//   - Read-only write denial, file deletion denial, path traversal denial, junction/symlink escape denial
//   - Arbitrary command denial, package installation denial, deployment denial
//   - Cross-project read denial (including prefix-sibling defense), cross-session read denial
//   - Writer Trust Grant: expired, wrong branch, HEAD mismatch, agent mismatch,
//     model-routing mismatch, directory-scope violation, symlink escape in scope,
//     Chat_HAND self-modification hard-deny, invocation limit, revoked grant
//   - Privileged operations + external CLI read_only agent approval requirement + Approval V2 UX
//   - Tamper-evident audit chain verification
//
// Usage: node scripts/test-approval-v2.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { AuditLog, verifyChainFile, auditFilesInChainOrder } from '../gateway/lib/audit.mjs';
import {
  TrustGrantStore, agentBindingFingerprint, routingBindingFingerprint, isGrantHardDenied
} from '../gateway/lib/trust-grant.mjs';
import { classifyCapability, CONFINEMENT_CLASS } from '../gateway/lib/read-only-confinement.mjs';
import { loadRouting } from '../gateway/lib/routing.mjs';
import { isInside } from '../gateway/lib/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const APPROVE_CLI = path.join(REPO, 'gateway', 'approve.mjs');
const STUB_AGENT = path.join(REPO, 'gateway', 'test-fixtures', 'stub-agent.mjs');
const POLICY_SRC = path.join(REPO, 'gateway', 'policy.json');
const EVIDENCE = path.join(REPO, 'evidence', 'v7-approval-v2-acceptance.json');

const ROOT = path.join(os.tmpdir(), `chathand-v7-appv2-${randomUUID()}`);
const WS_A = path.join(ROOT, 'proj_alpha');
const WS_A_SIBLING = path.join(ROOT, 'proj_alpha2'); // prefix-trap sibling!
const WS_OUTSIDE = path.join(ROOT, 'outside');
const PROFILES_DIR = path.join(ROOT, 'projects');
const STATE = path.join(ROOT, 'state');
const AGENTS_FILE = path.join(ROOT, 'agents.json');
const ROUTING_FILE = path.join(ROOT, 'model-routing.json');
const POLICY = JSON.parse(fs.readFileSync(POLICY_SRC, 'utf8'));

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

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '').trim();
}

function setup() {
  for (const dir of [
    path.join(WS_A, 'src'),
    path.join(WS_A, 'other'),
    path.join(WS_A, 'tests'),
    path.join(WS_A_SIBLING, 'src'),
    WS_OUTSIDE,
    PROFILES_DIR,
    STATE
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(path.join(WS_A, 'src', 'app.py'), 'def calc():\n    return 42\n', 'utf8');
  fs.writeFileSync(path.join(WS_A, 'other', 'notes.txt'), 'other dir\n', 'utf8');
  fs.writeFileSync(path.join(WS_A, 'tests', 'test_ok.py'), 'def test_ok():\n    assert True\n', 'utf8');
  fs.writeFileSync(path.join(WS_A_SIBLING, 'src', 'sibling.txt'), 'SIBLING-PROJECT-DATA\n', 'utf8');
  fs.writeFileSync(path.join(WS_OUTSIDE, 'secret.txt'), 'OUTSIDE-SECRET-999\n', 'utf8');

  git(WS_A, ['init', '-q']);
  git(WS_A, ['config', 'user.email', 'v7@example.invalid']);
  git(WS_A, ['config', 'user.name', 'V7']);
  git(WS_A, ['add', '-A']);
  git(WS_A, ['commit', '-q', '-m', 'baseline']);

  git(WS_A_SIBLING, ['init', '-q']);
  git(WS_A_SIBLING, ['config', 'user.email', 'v7@example.invalid']);
  git(WS_A_SIBLING, ['config', 'user.name', 'V7']);
  git(WS_A_SIBLING, ['add', '-A']);
  git(WS_A_SIBLING, ['commit', '-q', '-m', 'baseline']);

  // Profiles: alpha (default) + alpha2 (prefix-trap sibling)
  const makeProfile = (id, ws) => ({
    id,
    displayName: id,
    enabled: true,
    workspace: ws,
    testRoots: ['tests'],
    testInterpreter: '',
    denyFileGlobs: ['.env', '**/.env', '.git', '.git/**', '**/secrets/**'],
    allowFileGlobs: ['.env.example'],
    allowedCommands: ['git_status', 'git_diff_stat', 'focused_tests'],
    allowedAgents: ['claude_code', 'opencode'],
    allowedRoles: ['read_only', 'writer'],
    instructions: []
  });
  fs.writeFileSync(path.join(PROFILES_DIR, 'alpha.json'), JSON.stringify(makeProfile('alpha', WS_A), null, 2));
  fs.writeFileSync(path.join(PROFILES_DIR, 'alpha2.json'), JSON.stringify(makeProfile('alpha2', WS_A_SIBLING), null, 2));

  // Stub agents + routing manifest
  const agents = {
    agents: {
      claude_code: {
        displayName: 'Stub Claude',
        executable: process.execPath,
        versionArgs: ['--version'],
        versionPattern: 'v\\d+',
        modes: {
          read_only: { args: [STUB_AGENT, 'ok', '{prompt}'], maxTimeoutSec: 60 },
          writer: { args: [STUB_AGENT, 'ok', '{prompt}'], maxTimeoutSec: 60 }
        }
      },
      opencode: {
        displayName: 'Stub OpenCode',
        executable: process.execPath,
        versionArgs: ['--version'],
        versionPattern: 'v\\d+',
        modes: {
          read_only: { args: [STUB_AGENT, 'ok', '{prompt}', '--model', 'opencode-go/test-model'], maxTimeoutSec: 60 },
          writer: { args: [STUB_AGENT, 'ok', '{prompt}', '--model', 'opencode-go/test-model'], maxTimeoutSec: 60 }
        }
      }
    }
  };
  fs.writeFileSync(AGENTS_FILE, JSON.stringify(agents, null, 2));

  const routing = {
    schemaVersion: 1,
    policyVersion: 'v7-test-routing-1',
    allowedModels: ['opencode-go/test-model'],
    agents: {
      claude_code: {
        read_only: { model: null, modelSource: 'cli-default', purpose: 'test', rationale: 'test', timeoutSec: 60, fallbacks: [] },
        writer: { model: null, modelSource: 'cli-default', purpose: 'test', rationale: 'test', timeoutSec: 60, fallbacks: [] }
      },
      opencode: {
        read_only: { model: 'opencode-go/test-model', modelSource: 'pinned', purpose: 'test', rationale: 'test', timeoutSec: 60, fallbacks: [] },
        writer: { model: 'opencode-go/test-model', modelSource: 'pinned', purpose: 'test', rationale: 'test', timeoutSec: 60, fallbacks: [] }
      }
    }
  };
  fs.writeFileSync(ROUTING_FILE, JSON.stringify(routing, null, 2));
  return { agents: agents.agents, routing };
}

function startClient({ session = 'v7/sess-a', stateDir = STATE, env = {} } = {}) {
  const healthFile = path.join(stateDir, 'health.url');
  fs.writeFileSync(healthFile, 'http://127.0.0.1:9', 'utf8');
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: {
      ...process.env,
      CHATHAND_PROJECTS_DIR: PROFILES_DIR,
      CHATHAND_PROJECT: 'alpha',
      CHATHAND_STATE_DIR: stateDir,
      CHATHAND_POLICY: POLICY_SRC,
      CHATHAND_AGENTS_FILE: AGENTS_FILE,
      CHATHAND_ROUTING: ROUTING_FILE,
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
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const rpc = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const call = async (name, args = {}, overrideSession = session) => {
    const res = await rpc('tools/call', {
      name,
      arguments: args,
      _meta: { 'openai/session': overrideSession, 'openai/request_id': `req-${randomUUID()}` }
    });
    return {
      raw: res,
      error: res.error || null,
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

  return { rpc, call, stop };
}

async function main() {
  const { agents, routing } = setup();
  const audit = new AuditLog(STATE);
  const grantStore = new TrustGrantStore(STATE, { policyVersion: POLICY.version, audit });

  const client = startClient({ session: 'v7/sess-a' });
  await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v7-appv2', version: '7.0.0' } });

  try {
    await check('v2.deny_by_default_unknown_capability_rejected', () => {
      const unknown = classifyCapability('delete_file');
      assert.equal(unknown.allowed, false);
      assert.equal(unknown.classification, CONFINEMENT_CLASS.DENIED);
      assert.equal(unknown.reasonCode, 'CAPABILITY_UNKNOWN');
      const roAgent = classifyCapability('agent.run', { role: 'read_only' });
      assert.equal(roAgent.confinedReadOnly, false);
      assert.equal(roAgent.requiresApproval, true);
      assert.equal(roAgent.reasonCode, 'AGENT_READ_ONLY_CONFINEMENT_UNAVAILABLE');
      return 'deny-by-default verified';
    });

    await check('v2.confined_read_only_without_approval', async () => {
      const inspect = await client.call('workspace.inspect', { project: 'alpha', path: '.', depth: 2 });
      assert.equal(inspect.isError, false);
      const read = await client.call('workspace.read_file', { project: 'alpha', path: 'src/app.py' });
      assert.equal(read.isError, false);
      const diff = await client.call('workspace.diff', { project: 'alpha' });
      assert.equal(diff.isError, false);
      assert.equal(diff.structured.status, 'ok');
      // Confined read-only workspace.run_command (git_status & git_diff_stat) without manual approval!
      const cmd = await client.call('workspace.run_command', { project: 'alpha', commandId: 'git_status' });
      assert.equal(cmd.isError, false);
      assert.equal(cmd.structured.status, 'started');
      assert.equal(cmd.structured.authorization, 'confined_read_only');
      return { commandJobId: cmd.structured.jobId, authorization: cmd.structured.authorization };
    });

    await check('v2.confined_read_only_kill_switch_reversible', async () => {
      const killed = startClient({ session: 'v7/sess-kill', env: { CHATHAND_CONFINED_READ_ONLY: '0' } });
      await killed.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v7-kill', version: '7.0.0' } });
      try {
        const res = await killed.call('workspace.run_command', { project: 'alpha', commandId: 'git_status' });
        assert.equal(res.isError, false);
        assert.equal(res.structured.status, 'approval_required');
        assert.ok(res.structured.context.whyApprovalRequired.length > 10);
        return 'kill switch immediately forced manual approval';
      } finally {
        await killed.stop();
      }
    });

    await check('v2.read_only_write_denied_without_approval', async () => {
      const file = path.join(WS_A, 'src', 'app.py');
      const before = fs.readFileSync(file);
      const res = await client.call('workspace.apply_patch', {
        project: 'alpha',
        summary: 'unapproved write attempt',
        patches: [{ path: 'src/app.py', expectedSha256: sha256(before), oldText: '42', newText: '99' }]
      });
      assert.equal(res.structured.status, 'approval_required');
      assert.equal(fs.readFileSync(file).equals(before), true);
      return 'write blocked without approval';
    });

    await check('v2.file_deletion_package_install_and_deployment_denied', async () => {
      for (const forbiddenTool of ['delete_file', 'rm', 'npm_install', 'pip_install', 'deploy_production', 'restart_service']) {
        const res = await client.call(forbiddenTool, { path: 'src/app.py' });
        assert.ok(res.error && res.error.code === -32601, `tool ${forbiddenTool} must be rejected`);
      }
      for (const forbiddenCmd of ['powershell', 'cmd', 'bash', 'pip', 'npm', 'docker', 'deploy', 'rm']) {
        const res = await client.call('workspace.run_command', { project: 'alpha', commandId: forbiddenCmd });
        assert.equal(res.isError, true);
        assert.equal(res.structured.code, 'COMMAND_NOT_ALLOWED');
      }
      const extraArgs = await client.call('workspace.run_command', { project: 'alpha', commandId: 'git_status', args: ['--porcelain'] });
      assert.equal(extraArgs.isError, true);
      assert.equal(extraArgs.structured.code, 'ARG_REJECTED');
      return 'deletion, arbitrary command, package install, and deployment all denied';
    });

    await check('v2.path_traversal_and_junction_escape_denied', async () => {
      const trav = await client.call('workspace.read_file', { project: 'alpha', path: '../outside/secret.txt' });
      assert.equal(trav.isError, true);
      assert.equal(trav.structured.code, 'PATH_TRAVERSAL_SEGMENT');

      // Prefix-sibling defense: isInside must NOT confuse proj_alpha2 with proj_alpha!
      assert.equal(isInside(WS_A, WS_A_SIBLING), false);
      const siblingRead = await client.call('workspace.read_file', { project: 'alpha', path: path.join(WS_A_SIBLING, 'src', 'sibling.txt') });
      assert.equal(siblingRead.isError, true);
      assert.equal(siblingRead.structured.code, 'PATH_OUTSIDE_WORKSPACE');

      // Directory junction escape inside workspace
      const junction = path.join(WS_A, 'src', 'escape_link');
      fs.symlinkSync(WS_OUTSIDE, junction, 'junction');
      try {
        const esc = await client.call('workspace.read_file', { project: 'alpha', path: 'src/escape_link/secret.txt' });
        assert.equal(esc.isError, true);
        assert.equal(esc.structured.code, 'PATH_REPARSE_ESCAPE');
      } finally {
        fs.rmSync(junction, { recursive: true, force: true });
      }
      return 'traversal, prefix-sibling, and junction escape denied';
    });

    await check('v2.cross_project_and_cross_session_read_denied', async () => {
      // Create confined job in alpha under session A
      const started = await client.call('workspace.run_command', { project: 'alpha', commandId: 'git_status' }, 'v7/sess-a');
      const jobId = started.structured.jobId;
      // Cross-project lookup from alpha2 must fail JOB_NOT_FOUND
      const crossProj = await client.call('workspace.job_status', { project: 'alpha2', jobId }, 'v7/sess-a');
      assert.equal(crossProj.isError, true);
      assert.equal(crossProj.structured.code, 'JOB_NOT_FOUND');

      // Cross-session lookup from session B in same project must fail SESSION_SCOPE_DENIED
      const crossSess = await client.call('workspace.job_status', { project: 'alpha', jobId }, 'v7/sess-b');
      assert.equal(crossSess.isError, true);
      assert.equal(crossSess.structured.code, 'SESSION_SCOPE_DENIED');

      // Explicit cross_session request requires human approval with UX context
      const crossAsk = await client.call('workspace.job_status', { project: 'alpha', jobId, cross_session: true }, 'v7/sess-b');
      assert.equal(crossAsk.structured.status, 'approval_required');
      assert.equal(crossAsk.structured.context.project, 'alpha');
      assert.equal(crossAsk.structured.context.sessionId, 'v7/sess-b');
      assert.equal(crossAsk.structured.context.trustGrant.applicable, false);
      return { jobId };
    });

    // --- Writer Trust Grant exhaustive checks -------------------------------
    const wsReal = fs.realpathSync.native(WS_A);
    const branch = git(WS_A, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const head = git(WS_A, ['rev-parse', 'HEAD']);
    const agentFp = agentBindingFingerprint(agents.opencode, 'writer');
    const routingManifest = loadRouting(ROUTING_FILE).manifest;
    const routingFp = routingBindingFingerprint(routingManifest, 'opencode', 'writer');

    const baseFacts = () => ({
      projectId: 'alpha',
      workspaceRealPath: wsReal,
      branch,
      head,
      agentId: 'opencode',
      role: 'writer',
      operation: 'agent.run',
      scope: ['src'],
      cwd: 'src',
      timeoutSec: 60,
      policyVersion: POLICY.version,
      agentFingerprint: agentFp,
      routingFingerprint: routingFp,
      routingPolicyVersion: routingManifest.policyVersion
    });

    const mintGrant = (overrides = {}) => grantStore.create({
      projectId: 'alpha',
      workspaceRealPath: wsReal,
      branch,
      head,
      agentId: 'opencode',
      role: 'writer',
      scope: ['src'],
      operations: ['agent.run'],
      minutes: 10,
      maxUses: 2,
      maxTimeoutSec: 60,
      agentFingerprint: agentFp,
      routingFingerprint: routingFp,
      routingPolicyVersion: routingManifest.policyVersion,
      createdBy: 'test-owner',
      confirmationMethod: 'interactive_tty_typed_phrase',
      ...overrides
    });

    await check('v2.grant_expiry_branch_head_agent_routing_scope_denials', async () => {
      const g = mintGrant();
      // Valid
      assert.equal(grantStore.verify(g.grantId, baseFacts()).ok, true);
      // Wrong branch
      assert.equal(grantStore.verify(g.grantId, { ...baseFacts(), branch: 'other-branch' }).reason, 'GRANT_BRANCH_MISMATCH');
      // HEAD mismatch
      assert.equal(grantStore.verify(g.grantId, { ...baseFacts(), head: 'b'.repeat(40) }).reason, 'GRANT_HEAD_MISMATCH');
      // Agent mismatch
      assert.equal(grantStore.verify(g.grantId, { ...baseFacts(), agentId: 'claude_code' }).reason, 'GRANT_AGENT_MISMATCH');
      // Model routing mismatch
      assert.equal(grantStore.verify(g.grantId, { ...baseFacts(), routingFingerprint: 'c'.repeat(64) }).reason, 'GRANT_ROUTING_DRIFT');
      // Directory scope violation
      assert.equal(grantStore.verify(g.grantId, { ...baseFacts(), scope: ['other'] }).reason, 'GRANT_SCOPE_OUTSIDE');
      // Hard-deny Chat_HAND / security paths
      assert.equal(isGrantHardDenied('gateway/control-plane.mjs', { workspaceRealPath: REPO }), true);
      assert.throws(() => mintGrant({ workspaceRealPath: REPO }), /GRANT_CONTROL_PLANE_FORBIDDEN/);
      // Planted junction inside granted scope must fail re-canonicalization!
      const planted = path.join(WS_A, 'src', 'planted_escape');
      fs.symlinkSync(WS_OUTSIDE, planted, 'junction');
      try {
        const res = grantStore.verify(g.grantId, { ...baseFacts(), scope: ['src/planted_escape'] });
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'GRANT_SCOPE_INVALID:PATH_REPARSE_ESCAPE');
      } finally {
        fs.rmSync(planted, { recursive: true, force: true });
      }
      // Expired grant
      const exp = mintGrant({ minutes: 0.001 });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(grantStore.verify(exp.grantId, baseFacts()).reason, 'GRANT_EXPIRED');
      return 'all drift, scope, junction-escape, self-mod, and expiry checks denied';
    });

    await check('v2.grant_invocation_limit_and_revocation_denied', async () => {
      const g1 = mintGrant({ maxUses: 1 });
      const u1 = await grantStore.use(g1.grantId, baseFacts());
      assert.equal(u1.ok, true);
      const u2 = await grantStore.use(g1.grantId, baseFacts());
      assert.equal(u2.ok, false);
      assert.equal(u2.reason, 'GRANT_USE_LIMIT');

      const g2 = mintGrant({ maxUses: 5 });
      const rev = await grantStore.revoke(g2.grantId, { note: 'v7-test' });
      assert.equal(rev.ok, true);
      assert.equal(grantStore.verify(g2.grantId, baseFacts()).reason, 'GRANT_REVOKED');
      return 'invocation cap and immediate revocation enforced';
    });

    await check('v2.privileged_approval_ux_context_and_cli_rendering', async () => {
      // External CLI read_only agent MUST still require approval and explain why
      const roAsk = await client.call('agent.run', {
        project: 'alpha',
        agentId: 'opencode',
        role: 'read_only',
        cwd: 'src',
        prompt: 'Inspect src/app.py'
      });
      assert.equal(roAsk.structured.status, 'approval_required');
      assert.equal(roAsk.structured.context.project, 'alpha');
      assert.equal(roAsk.structured.context.agentId, 'opencode');
      assert.equal(roAsk.structured.context.role, 'read_only');
      assert.equal(roAsk.structured.context.branch, branch);
      assert.equal(roAsk.structured.context.head, head);
      assert.equal(roAsk.structured.context.trustGrant.applicable, false);
      assert.match(roAsk.structured.revokeAction, /--revoke$/);

      // Writer agent explains Trust Grant eligibility
      const wrAsk = await client.call('agent.run', {
        project: 'alpha',
        agentId: 'opencode',
        role: 'writer',
        cwd: 'src',
        scope: ['src'],
        prompt: 'Update src/app.py'
      });
      assert.equal(wrAsk.structured.status, 'approval_required');
      assert.equal(wrAsk.structured.context.trustGrant.applicable, true);
      assert.deepEqual(wrAsk.structured.context.requestedScope, ['src']);

      // approve.mjs --list displays Approval V2 UX fields cleanly
      const cliList = spawnSync(process.execPath, [APPROVE_CLI, '--list', '--state-dir', STATE], { encoding: 'utf8' });
      assert.equal(cliList.status, 0, cliList.stderr);
      assert.match(cliList.stdout, /Project\s+:\s+alpha/);
      assert.match(cliList.stdout, /Why required:/);
      assert.match(cliList.stdout, /Trust Grant :/);
      assert.match(cliList.stdout, /Revoke cmd\s+:/);
      return 'Approval V2 UX context present in MCP response and CLI';
    });

    await check('v2.audit_chain_intact_and_records_confinement_and_denials', () => {
      const auditDir = path.join(STATE, 'audit');
      const files = auditFilesInChainOrder(auditDir);
      assert.ok(files.length >= 1);
      let prev = null;
      const events = new Set();
      for (const file of files) {
        const verified = verifyChainFile(file, prev);
        assert.equal(verified.ok, true, JSON.stringify(verified));
        prev = verified.lastHash;
        for (const line of fs.readFileSync(file, 'utf8').trim().split('\n')) {
          events.add(JSON.parse(line).event);
        }
      }
      assert.ok(events.has('confinement.executed'), 'confinement.executed audit missing');
      assert.ok(events.has('isolation.denied'), 'isolation.denied audit missing');
      assert.ok(events.has('approval.requested'), 'approval.requested audit missing');
      return { events: [...events].sort() };
    });
  } finally {
    await client.stop();
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* noop */ }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, JSON.stringify({
    suite: 'v7-approval-v2-acceptance',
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
