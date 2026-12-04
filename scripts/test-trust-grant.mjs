// Trust Grant acceptance: unit invariants + real control-plane integration.
//
// Synthetic project/agent only. Never touches EIMS, Chat_HAND source, or a real
// approval. Uses a disposable git repository so branch/HEAD binding is real, and
// a disposable state directory so no real grant is ever created.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  TrustGrantStore, isGrantHardDenied, isControlPlaneWorkspace,
  agentBindingFingerprint, routingBindingFingerprint, grantReference,
  MAX_GRANT_USES
} from '../gateway/lib/trust-grant.mjs';
import { AuditLog, stableStringify } from '../gateway/lib/audit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const TRUST_CLI = path.join(REPO, 'gateway', 'trust-grant.mjs');
const POLICY = path.join(REPO, 'gateway', 'policy.json');
const STUB = path.join(REPO, 'gateway', 'test-fixtures', 'stub-agent.mjs');
const EVIDENCE = path.join(REPO, 'evidence', 'trust-grant-acceptance.json');
const policy = JSON.parse(fs.readFileSync(POLICY, 'utf8'));

const ROOT = path.join(os.tmpdir(), `chathand-trust-${randomUUID()}`);
const STATE = path.join(ROOT, 'state');
const PROFILES = path.join(ROOT, 'projects');
const WORK = path.join(ROOT, 'work');
const SESSION = 'v1/trust-grant-test';
const results = [];
const clients = new Set();
let setupContext = null;
let setupClientContext = null;

function check(name, fn) {
  return Promise.resolve().then(fn).then((detail) => {
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  }).catch((error) => {
    results.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  });
}

function git(args) {
  const result = spawnSync('git', ['-C', WORK, ...args], {
    encoding: 'utf8', timeout: 20000, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  });
  assert.equal(result.status, 0, result.stderr || `git ${args.join(' ')} failed`);
  return String(result.stdout || '').trim();
}

function setup() {
  for (const dir of [
    STATE, PROFILES, WORK,
    path.join(WORK, 'scripts', 'agent-monitor'),
    path.join(WORK, 'other'),
    path.join(WORK, 'src', 'feature')
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(WORK, 'scripts', 'agent-monitor', 'keep.txt'), 'keep\n', 'utf8');
  fs.writeFileSync(path.join(WORK, 'other', 'keep.txt'), 'other\n', 'utf8');
  fs.writeFileSync(path.join(WORK, 'src', 'app.js'), 'export const app = true;\n', 'utf8');
  fs.writeFileSync(path.join(WORK, 'src', 'feature', 'keep.txt'), 'feature\n', 'utf8');

  git(['init']);
  git(['config', 'user.email', 'trust-test@example.invalid']);
  git(['config', 'user.name', 'Trust Test']);
  git(['add', '.']);
  git(['commit', '-m', 'initial']);

  fs.writeFileSync(path.join(PROFILES, 'alpha.json'), JSON.stringify({
    id: 'alpha',
    displayName: 'alpha',
    enabled: true,
    workspace: WORK,
    testRoots: ['tests'],
    denyFileGlobs: ['.env', '.git', '.git/**'],
    allowFileGlobs: [],
    allowedCommands: [],
    allowedAgents: ['stub_write', 'stub_ok', 'stub_hard'],
    allowedRoles: ['read_only', 'writer']
  }, null, 2), 'utf8');

  const mode = (behavior, extra = [], maxTimeoutSec = 120) => ({
    args: [STUB, behavior, '{prompt}', ...extra, '--model', 'stub/model-ok'],
    maxTimeoutSec
  });
  const registry = {
    agents: {
      stub_write: {
        executable: process.execPath,
        versionArgs: ['--version'],
        versionPattern: 'v\\d+',
        modes: { writer: mode('write-inside'), read_only: mode('ok') }
      },
      stub_ok: {
        executable: process.execPath,
        versionArgs: ['--version'],
        versionPattern: 'v\\d+',
        modes: { read_only: mode('ok') }
      },
      stub_hard: {
        executable: process.execPath,
        versionArgs: ['--version'],
        versionPattern: 'v\\d+',
        modes: { writer: mode('write-rel', ['nested/.claude/settings.json']) }
      }
    }
  };
  const agentsFile = path.join(ROOT, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify(registry, null, 2), 'utf8');

  const routing = {
    schemaVersion: 1,
    policyVersion: 'trust-grant.test',
    enforcement: { outputTokenCap: 'unsupported', maxOutputTokens: null },
    allowedModels: ['stub/model-ok'],
    agents: Object.fromEntries(Object.entries(registry.agents).map(([id, agent]) => [id,
      Object.fromEntries(Object.keys(agent.modes).map((role) => [role,
        { model: 'stub/model-ok', modelSource: 'pinned', purpose: 'trust grant test', timeoutSec: 120, fallbacks: [] }]))]))
  };
  const routingFile = path.join(ROOT, 'routing.json');
  fs.writeFileSync(routingFile, JSON.stringify(routing, null, 2), 'utf8');
  const preflightFile = path.join(ROOT, 'routing.verified.json');
  fs.writeFileSync(preflightFile, JSON.stringify({ policyVersion: 'trust-grant.test', passed: true, verifiedAt: new Date().toISOString(), liveSmoke: false }), 'utf8');

  return { agentsFile, routingFile, preflightFile };
}

function baseEnv(ctx) {
  return {
    ...process.env,
    CHATHAND_STATE_DIR: STATE,
    CHATHAND_PROJECTS_DIR: PROFILES,
    CHATHAND_AGENTS_FILE: ctx.agentsFile,
    CHATHAND_ROUTING: ctx.routingFile,
    CHATHAND_ROUTING_PREFLIGHT: ctx.preflightFile,
    CHATHAND_PROJECT: 'alpha',
    CHATHAND_MONITOR: '0'
  };
}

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
    const timer = setTimeout(() => reject(new Error(`rpc timeout ${method}`)), 120000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (name, args = {}) => {
    const message = await rpc('tools/call', { name, arguments: args, _meta: { 'openai/session': SESSION } });
    if (message.error) throw new Error(message.error.message);
    return message.result.structuredContent || message.result;
  };
  const client = { child, rpc, call, async stop() { try { child.stdin.end(); } catch { /* noop */ } await new Promise((r) => setTimeout(r, 200)); try { child.kill(); } catch { /* noop */ } } };
  clients.add(client);
  return client;
}

function currentFacts() {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = git(['rev-parse', 'HEAD']);
  return {
    branch,
    head,
    workspaceRealPath: fs.realpathSync.native(WORK),
    policyVersion: policy.version
  };
}

function bindingFor(agentId, role) {
  const agents = JSON.parse(fs.readFileSync(setupContext.agentsFile, 'utf8')).agents;
  const routing = JSON.parse(fs.readFileSync(setupContext.routingFile, 'utf8'));
  return {
    agentFingerprint: agentBindingFingerprint(agents[agentId], role),
    routingFingerprint: routingBindingFingerprint(routing, agentId, role),
    routingPolicyVersion: routing.policyVersion
  };
}

function makeGrant(store, {
  agentId = 'stub_write',
  role = 'writer',
  scope = ['src/feature'],
  minutes = 10,
  maxUses = 5,
  maxTimeoutSec = 300,
  ...overrides
} = {}) {
  const id = currentFacts();
  return store.create({
    projectId: 'alpha',
    workspaceRealPath: id.workspaceRealPath,
    branch: id.branch,
    head: id.head,
    agentId,
    role,
    scope,
    minutes,
    maxUses,
    maxTimeoutSec,
    confirmationMethod: 'interactive_tty_typed_phrase',
    createdBy: 'trust-test',
    ...bindingFor(agentId, role),
    ...overrides
  });
}

function factsFor(store, grant, overrides = {}) {
  return {
    projectId: grant.projectId,
    workspaceRealPath: grant.workspaceRealPath,
    branch: grant.branch,
    head: grant.head,
    agentId: grant.agentId,
    role: grant.role,
    operation: 'agent.run',
    scope: [...grant.scope],
    cwd: grant.scope[0] || '.',
    timeoutSec: 120,
    policyVersion: store.policyVersion,
    agentFingerprint: grant.agentFingerprint,
    routingFingerprint: grant.routingFingerprint,
    routingPolicyVersion: grant.routingPolicyVersion,
    ...overrides
  };
}

function legacyReadOnlyGrant(store) {
  // A legacy/hand-edited grant record is still refused by verification; this
  // exercises the defense-in-depth check without ever creating a real grant.
  const grant = makeGrant(store, { agentId: 'stub_write', role: 'writer' });
  const file = path.join(store.dir, `${grant.grantId}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.role = 'read_only';
  const { hmac, ...rest } = record;
  record.hmac = createHmac('sha256', store._key()).update(stableStringify(rest)).digest('hex');
  fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
  return record;
}

async function unitTests() {
  await check('grant.default_off_no_grants', () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    assert.deepEqual(store.list(), []);
  });

  await check('grant.valid_create_and_verify', () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const grant = makeGrant(store);
    const verified = store.verify(grant.grantId, factsFor(store, grant));
    assert.equal(verified.ok, true);
    assert.equal(verified.grant.scope[0], 'src/feature');
    assert.match(grant.agentFingerprint, /^[a-f0-9]{64}$/);
    assert.equal(grantReference(grant.grantId).length, 16);
    return { grantId: grant.grantId };
  });

  await check('grant.tamper_fails_integrity', () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const grant = makeGrant(store);
    const file = path.join(store.dir, `${grant.grantId}.json`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.maxUses = 999;
    fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
    assert.equal(store.verify(grant.grantId, factsFor(store, grant)).reason, 'GRANT_INTEGRITY_FAILED');
  });

  await check('grant.branch_head_project_agent_role_bindings', () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const grant = makeGrant(store);
    for (const [field, value, reason] of [
      ['projectId', 'beta', 'GRANT_PROJECT_MISMATCH'],
      ['branch', 'other', 'GRANT_BRANCH_MISMATCH'],
      ['head', '0'.repeat(40), 'GRANT_HEAD_MISMATCH'],
      ['agentId', 'stub_ok', 'GRANT_AGENT_MISMATCH'],
      ['role', 'read_only', 'GRANT_ROLE_MISMATCH'],
      ['operation', 'workspace.apply_patch', 'GRANT_OPERATION_NOT_ALLOWED'],
      ['agentFingerprint', 'a'.repeat(64), 'GRANT_AGENT_DRIFT'],
      ['routingFingerprint', 'b'.repeat(64), 'GRANT_ROUTING_DRIFT'],
      ['routingPolicyVersion', 'other-policy', 'GRANT_ROUTING_DRIFT']
    ]) {
      assert.equal(store.verify(grant.grantId, factsFor(store, grant, { [field]: value })).reason, reason);
    }
    assert.equal(store.verify(grant.grantId, factsFor(store, grant, { workspaceRealPath: path.join(WORK, 'other') })).reason, 'GRANT_WORKSPACE_MISMATCH');
  });

  await check('grant.scope_outside_and_hard_deny', () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const grant = makeGrant(store);
    assert.equal(store.verify(grant.grantId, factsFor(store, grant, { scope: ['other'] })).reason, 'GRANT_SCOPE_OUTSIDE');
    assert.throws(() => makeGrant(store, { scope: ['gateway'] }), /GRANT_SCOPE_HARD_DENIED/);
    assert.throws(() => makeGrant(store, { scope: ['../escape'] }), /GRANT_SCOPE_INVALID/);
    const link = path.join(WORK, 'escape-link');
    if (!fs.existsSync(link)) {
      fs.symlinkSync(process.env.SystemRoot || 'C:\\Windows', link, 'junction');
    }
    assert.throws(() => makeGrant(store, { scope: ['escape-link'] }), /GRANT_SCOPE_INVALID/);
    assert.equal(store.verify(grant.grantId, factsFor(store, grant, { scope: ['scripts/agent-monitor/../gateway'] })).reason, 'GRANT_SCOPE_HARD_DENIED');
    assert.throws(() => makeGrant(store, { workspaceRealPath: REPO, scope: ['scripts'] }), /GRANT_CONTROL_PLANE_FORBIDDEN/);
    assert.equal(isControlPlaneWorkspace(REPO), true);
    assert.equal(isGrantHardDenied('gateway/policy.json'), true);
    assert.equal(isGrantHardDenied('scripts/agent-monitor', { workspaceRealPath: WORK }), true);
    assert.equal(isGrantHardDenied('scripts/build.ps1', { workspaceRealPath: WORK }), false);
  });

  await check('grant.hard_deny_every_segment_and_changed_path_rules', () => {
    for (const denied of [
      'src/.git/config',
      'src/nested/.git/HEAD',
      'src/.github/workflows/ci.yml',
      'src/.husky/pre-commit',
      'src/.claude/settings.json',
      'src/CLAUDE.local.md',
      'src/AGENTS.override.md',
      'src/GEMINI.md',
      'src/.cursorrules',
      'src/.cursor/mcp.json',
      'src/.codex/config.toml',
      'src/.vscode/mcp.json',
      'src/.windsurfrules',
      'src/.aider.conf.yml',
      'src/trust-grants/grant.json',
      'src/trust-grant.key',
      'docs/CLAUDE.md',
      'AGENTS.md',
      'nested/.mcp.json',
      'nested/.opencode/config.json',
      'opencode.json',
      'src/gateway/control-plane.mjs',
      'src/gateway/policy.json',
      'scripts/agent-monitor/Watch-EimsAgentJobs.ps1',
      'tools/scripts/agent-monitor/run.ps1',
      'src/.env.local',
      'src/server.pem',
      'src/credentials-prod.json'
    ]) {
      assert.equal(isGrantHardDenied(denied, { workspaceRealPath: WORK }), true, denied);
    }
    for (const allowed of [
      'src/app.js',
      'src/feature/component.tsx',
      'src/.gitignore',
      'tests/trust-grant.test.mjs',
      'docs/usage.md',
      'scripts/build.ps1'
    ]) {
      assert.equal(isGrantHardDenied(allowed, { workspaceRealPath: WORK }), false, allowed);
    }
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    assert.throws(() => makeGrant(store, { scope: ['src/nested/.git/config'] }), /GRANT_SCOPE_HARD_DENIED/);
    assert.throws(() => makeGrant(store, { scope: ['src/.claude'] }), /GRANT_SCOPE_HARD_DENIED/);
    assert.throws(() => makeGrant(store, { scope: ['scripts/agent-monitor'] }), /GRANT_SCOPE_HARD_DENIED/);
    // Ordinary code scopes remain usable.
    const ordinary = makeGrant(store, { scope: ['src', 'tests'], agentId: 'stub_write' });
    assert.equal(store.verify(ordinary.grantId, factsFor(store, ordinary, { scope: ['src/feature'] })).ok, true);
    assert.equal(store.verify(ordinary.grantId, factsFor(store, ordinary, { scope: ['src/.claude'] })).reason, 'GRANT_SCOPE_HARD_DENIED');
  });

  await check('grant.read_only_disabled', () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    assert.throws(() => makeGrant(store, { agentId: 'stub_ok', role: 'read_only' }), /GRANT_READ_ONLY_DISABLED/);
    const legacy = legacyReadOnlyGrant(store);
    assert.equal(store.verify(legacy.grantId, {
      ...factsFor(store, legacy),
      role: 'read_only',
      scope: [],
      cwd: legacy.scope[0]
    }).reason, 'GRANT_READ_ONLY_DISABLED');
  });

  await check('grant.expiry_and_revocation', async () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const expired = makeGrant(store, { minutes: 0.02, maxUses: 2 });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(store.verify(expired.grantId, factsFor(store, expired)).reason, 'GRANT_EXPIRED');
    const revoked = makeGrant(store);
    assert.equal((await store.revoke(revoked.grantId)).ok, true);
    assert.equal(store.verify(revoked.grantId, factsFor(store, revoked)).reason, 'GRANT_REVOKED');
  });

  await check('grant.policy_drift', () => {
    const first = new TrustGrantStore(STATE, { policyVersion: 'test.v1', audit: new AuditLog(STATE) });
    const grant = makeGrant(first);
    const second = new TrustGrantStore(STATE, { policyVersion: 'test.v2', audit: new AuditLog(STATE) });
    const facts = factsFor(second, grant, { policyVersion: 'test.v2' });
    assert.equal(second.verify(grant.grantId, facts).reason, 'GRANT_POLICY_DRIFT');
  });

  await check('grant.use_limit_and_concurrency', async () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const grant = makeGrant(store, { maxUses: 1 });
    const facts = factsFor(store, grant);
    const one = await store.use(grant.grantId, facts);
    const two = await store.use(grant.grantId, facts);
    assert.equal(one.ok, true);
    assert.equal(two.ok, false);
    assert.equal(two.reason, 'GRANT_USE_LIMIT');
    assert.ok(grant.maxUses <= MAX_GRANT_USES);
  });

  await check('grant.concurrent_use_single_winner', async () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const grant = makeGrant(store, { maxUses: 1 });
    const helper = path.join(ROOT, 'use-once.mjs');
    fs.writeFileSync(helper, [
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      'const [repo, state, policyVersion, id, factsJson, startAt] = process.argv.slice(2);',
      "const { TrustGrantStore } = await import(pathToFileURL(path.join(repo, 'gateway', 'lib', 'trust-grant.mjs')).href);",
      "const { AuditLog } = await import(pathToFileURL(path.join(repo, 'gateway', 'lib', 'audit.mjs')).href);",
      'while (Date.now() < Number(startAt)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); }',
      'const store = new TrustGrantStore(state, { policyVersion, audit: new AuditLog(state), lockTimeoutMs: 30000 });',
      'const result = await store.use(id, JSON.parse(factsJson));',
      'console.log(JSON.stringify(result.ok ? { ok: true } : { ok: false, reason: result.reason }));'
    ].join('\n'), 'utf8');
    const facts = factsFor(store, grant);
    const startAt = String(Date.now() + 500);
    const runOne = () => new Promise((resolve) => {
      const child = spawn(process.execPath, [helper, REPO, STATE, policy.version, grant.grantId, JSON.stringify(facts), startAt], { windowsHide: true });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
      child.on('close', () => {
        try { resolve(JSON.parse(out.trim())); } catch { resolve({ ok: false, reason: 'PARSE_FAILED' }); }
      });
    });
    const [a, b] = await Promise.all([runOne(), runOne()]);
    const winners = [a, b].filter((item) => item.ok === true).length;
    assert.equal(winners, 1, JSON.stringify([a, b]));
    assert.equal([a, b].filter((item) => item.reason === 'GRANT_USE_LIMIT').length, 1);
  });

  await check('grant.audit_required_before_authority', async () => {
    const real = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const before = real.list().length;
    const failing = new TrustGrantStore(STATE, {
      policyVersion: policy.version,
      audit: { record() { throw new Error('AUDIT_DOWN'); } }
    });
    assert.throws(() => makeGrant(failing), /AUDIT_DOWN/);
    assert.equal(real.list().length, before, 'failed audit must not leave a live grant file');

    const grant = makeGrant(real);
    const usesBefore = grant.uses;
    const useFailing = new TrustGrantStore(STATE, {
      policyVersion: policy.version,
      audit: { record() { throw new Error('AUDIT_DOWN'); } }
    });
    const result = await useFailing.use(grant.grantId, factsFor(useFailing, grant));
    assert.equal(result.ok, false);
    assert.match(result.reason, /GRANT_AUDIT_FAILED/);
    assert.equal(real.get(grant.grantId).uses, usesBefore, 'failed audit must not consume a use');
  });

  await check('grant.lock_owner_token_and_stale_takeover', async () => {
    const store = new TrustGrantStore(STATE, {
      policyVersion: policy.version,
      audit: new AuditLog(STATE),
      lockTimeoutMs: 150,
      lockStaleMs: 5000
    });
    const grant = makeGrant(store, { maxUses: 5 });
    const lock = path.join(store.dir, `${grant.grantId}.lock`);
    // A fresh foreign lock is never stolen.
    fs.writeFileSync(lock, 'foreign-owner-token', { encoding: 'utf8', mode: 0o600 });
    const busy = await store.use(grant.grantId, factsFor(store, grant));
    assert.equal(busy.ok, false);
    assert.equal(busy.reason, 'GRANT_LOCK_BUSY');
    // A stale foreign lock is taken over only after its exact token is observed.
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    const taken = await store.use(grant.grantId, factsFor(store, grant));
    assert.equal(taken.ok, true, JSON.stringify(taken));
    assert.equal(fs.existsSync(lock), false);
    // Release must not delete a lock replaced by another owner mid-critical-section.
    await store._withLock(grant.grantId, () => {
      fs.writeFileSync(lock, 'replacement-owner-token', { encoding: 'utf8', mode: 0o600 });
    });
    assert.equal(fs.readFileSync(lock, 'utf8'), 'replacement-owner-token');
    fs.rmSync(lock, { force: true });
  });

  await check('grant.self_authorization_surface_absent', async () => {
    const client = startClient(setupClientContext.env);
    const list = await client.rpc('tools/list', {});
    const names = list.result.tools.map((tool) => tool.name);
    assert.equal(names.some((name) => /trust.?grant/i.test(name)), false);
    await client.stop();
  });
}

async function integrationTests(ctx) {
  const client = startClient(ctx.env);
  await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'trust-grant', version: '1' } });

  const baseArgs = {
    project: 'alpha', agentId: 'stub_write', role: 'writer',
    cwd: 'src', scope: ['src'],
    prompt: 'create a probe inside the granted scope', timeoutSec: 120
  };

  const createGrant = (options = {}) => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    return makeGrant(store, { scope: ['src'], ...options });
  };

  await check('cli.refuses_noninteractive_grant_creation', async () => {
    const before = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) }).list().length;
    const run = spawnSync(process.execPath, [
      TRUST_CLI, 'create', '--project', 'alpha', '--agent', 'stub_write', '--role', 'writer',
      '--scope', 'scripts/agent-monitor', '--yes'
    ], { env: { ...ctx.env, CHATHAND_STATE_DIR: STATE }, encoding: 'utf8', timeout: 60000 });
    assert.equal(run.status, 3, run.stderr);
    assert.match(run.stderr, /Refusing non-interactive/);
    assert.equal(new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) }).list().length, before);
  });

  await check('cli.create_has_no_yes_bypass', () => {
    const usage = spawnSync(process.execPath, [TRUST_CLI, '--help'], {
      env: { ...ctx.env, CHATHAND_STATE_DIR: STATE }, encoding: 'utf8', timeout: 60000
    });
    assert.equal(usage.status, 0, usage.stderr);
    assert.doesNotMatch(usage.stdout, /create .*--yes/);
    assert.match(usage.stdout, /--yes is\s+not accepted/);
  });

  let grant = null;
  await check('integration.cli_create_and_grant_use', async () => {
    grant = createGrant();
    const approvalsDir = path.join(STATE, 'approvals');
    const approvalsBefore = fs.existsSync(approvalsDir) ? fs.readdirSync(approvalsDir).filter((n) => n.endsWith('.json')).length : 0;
    const started = await client.call('agent.run', { ...baseArgs, trust_grant_id: grant.grantId });
    assert.equal(started.status, 'started', JSON.stringify(started));
    assert.equal(started.authorization, 'trust_grant');
    assert.equal(started.approvalId, null);
    assert.equal(started.trustGrantId, undefined, 'raw bearer id must not be returned');
    assert.equal(started.trustGrantRef, grantReference(grant.grantId));
    const waited = await client.call('jobs.wait', { project: 'alpha', jobId: started.jobId, waitMs: 20000 });
    assert.equal(waited.job.status, 'completed', JSON.stringify(waited));
    assert.equal(waited.job.trustGrantId, undefined, 'raw bearer id must not be in job summaries');
    assert.equal(waited.job.trustGrantRef, grantReference(grant.grantId));
    assert.equal(fs.existsSync(path.join(WORK, 'src', 'probe.txt')), true);
    const meta = JSON.parse(fs.readFileSync(path.join(STATE, 'artifacts', 'alpha', started.jobId, 'job.json'), 'utf8'));
    assert.equal(meta.trustGrantId, undefined);
    assert.equal(meta.trustGrantRef, grantReference(grant.grantId));
    assert.equal(meta.authorization, 'trust_grant');
    const approvalsAfter = fs.existsSync(approvalsDir) ? fs.readdirSync(approvalsDir).filter((n) => n.endsWith('.json')).length : 0;
    assert.equal(approvalsAfter, approvalsBefore, 'a grant use must not create an approval record');
    return { jobId: started.jobId };
  });

  await check('integration.no_grant_still_requires_approval', async () => {
    const request = await client.call('agent.run', baseArgs);
    assert.equal(request.status, 'approval_required');
    assert.ok(request.approvalId);
    return { approvalId: request.approvalId };
  });

  await check('integration.read_only_manual_approval_still_works', async () => {
    const request = await client.call('agent.run', {
      project: 'alpha', agentId: 'stub_ok', role: 'read_only',
      cwd: 'scripts/agent-monitor', prompt: 'read only manual approval'
    });
    assert.equal(request.status, 'approval_required');
    assert.ok(request.approvalId);
    assert.equal(request.authorization, undefined);
  });

  await check('integration.read_only_grant_denied', async () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    const legacy = legacyReadOnlyGrant(store);
    const denied = await client.call('agent.run', {
      project: 'alpha', agentId: 'stub_ok', role: 'read_only',
      cwd: 'scripts/agent-monitor', prompt: 'read only grant',
      trust_grant_id: legacy.grantId
    });
    assert.equal(denied.code, 'TRUST_GRANT_DENIED');
    assert.equal(denied.detail, 'GRANT_READ_ONLY_DISABLED');
  });

  await check('integration.out_of_scope_denied_without_approval', async () => {
    const denied = await client.call('agent.run', { ...baseArgs, scope: ['other'], cwd: 'other', trust_grant_id: grant.grantId });
    assert.equal(denied.status, 'denied');
    assert.equal(denied.code, 'TRUST_GRANT_DENIED');
    assert.match(denied.detail, /GRANT_SCOPE_OUTSIDE/);
    return { code: denied.code };
  });

  await check('integration.approval_and_grant_conflict', async () => {
    const conflict = await client.call('agent.run', { ...baseArgs, trust_grant_id: grant.grantId, approval_id: randomUUID() });
    assert.equal(conflict.code, 'AUTHORIZATION_CONFLICT');
  });

  await check('integration.head_drift_denied', async () => {
    git(['commit', '--allow-empty', '-m', 'drift']);
    const denied = await client.call('agent.run', { ...baseArgs, trust_grant_id: grant.grantId });
    assert.equal(denied.code, 'TRUST_GRANT_DENIED');
    assert.equal(denied.detail, 'GRANT_HEAD_MISMATCH');
    // restore the original HEAD so later tests are stable
    git(['reset', '--hard', 'HEAD~1']);
    return { detail: denied.detail };
  });

  await check('integration.branch_drift_denied', async () => {
    const branchGrant = createGrant();
    const original = currentFacts().branch;
    git(['checkout', '-b', 'tmp-branch-drift']);
    try {
      const denied = await client.call('agent.run', { ...baseArgs, trust_grant_id: branchGrant.grantId });
      assert.equal(denied.code, 'TRUST_GRANT_DENIED');
      assert.equal(denied.detail, 'GRANT_BRANCH_MISMATCH');
    } finally {
      git(['checkout', original]);
    }
  });

  await check('integration.agent_binding_drift_denied', async () => {
    const driftGrant = createGrant();
    const original = fs.readFileSync(ctx.agentsFile, 'utf8');
    const changed = JSON.parse(original);
    changed.agents.stub_write.modes.writer.maxTimeoutSec = 121;
    fs.writeFileSync(ctx.agentsFile, JSON.stringify(changed, null, 2), 'utf8');
    try {
      const denied = await client.call('agent.run', { ...baseArgs, trust_grant_id: driftGrant.grantId });
      assert.equal(denied.code, 'TRUST_GRANT_DENIED');
      assert.equal(denied.detail, 'GRANT_AGENT_DRIFT');
    } finally {
      fs.writeFileSync(ctx.agentsFile, original, 'utf8');
    }
  });

  await check('integration.routing_binding_drift_denied', async () => {
    const driftGrant = createGrant();
    const original = fs.readFileSync(ctx.routingFile, 'utf8');
    const changed = JSON.parse(original);
    changed.agents.stub_write.writer.purpose = 'drifted purpose';
    fs.writeFileSync(ctx.routingFile, JSON.stringify(changed, null, 2), 'utf8');
    try {
      const denied = await client.call('agent.run', { ...baseArgs, trust_grant_id: driftGrant.grantId });
      assert.equal(denied.code, 'TRUST_GRANT_DENIED');
      assert.equal(denied.detail, 'GRANT_ROUTING_DRIFT');
    } finally {
      fs.writeFileSync(ctx.routingFile, original, 'utf8');
    }
  });

  await check('integration.nested_hard_denied_changed_path', async () => {
    const hardGrant = createGrant({ agentId: 'stub_hard', scope: ['src'], cwd: undefined });
    const started = await client.call('agent.run', {
      project: 'alpha', agentId: 'stub_hard', role: 'writer',
      cwd: 'src', scope: ['src'], prompt: 'write nested agent config',
      timeoutSec: 120, trust_grant_id: hardGrant.grantId
    });
    assert.equal(started.status, 'started', JSON.stringify(started));
    const waited = await client.call('jobs.wait', { project: 'alpha', jobId: started.jobId, waitMs: 20000 });
    assert.equal(waited.job.status, 'failed', JSON.stringify(waited.job));
    assert.ok(Array.isArray(waited.job.scopeViolation));
    assert.ok(waited.job.scopeViolation.includes('src/nested/.claude/settings.json'), JSON.stringify(waited.job.scopeViolation));
    // Leave the workspace clean for the revocation/expiry checks that reuse src.
    fs.rmSync(path.join(WORK, 'src', 'nested'), { recursive: true, force: true });
  });

  await check('integration.revocation_is_immediate', async () => {
    const store = new TrustGrantStore(STATE, { policyVersion: policy.version, audit: new AuditLog(STATE) });
    assert.equal((await store.revoke(grant.grantId, { note: 'test revoke' })).ok, true);
    const denied = await client.call('agent.run', { ...baseArgs, trust_grant_id: grant.grantId });
    assert.equal(denied.code, 'TRUST_GRANT_DENIED');
    assert.equal(denied.detail, 'GRANT_REVOKED');
  });

  await check('integration.expiry_denied', async () => {
    const short = createGrant({ minutes: 0.02, maxUses: 2 });
    await new Promise((r) => setTimeout(r, 1500));
    const denied = await client.call('agent.run', { ...baseArgs, trust_grant_id: short.grantId });
    assert.equal(denied.code, 'TRUST_GRANT_DENIED');
    assert.equal(denied.detail, 'GRANT_EXPIRED');
  });

  await check('integration.audit_records_grant_use_and_denial', async () => {
    const dir = path.join(STATE, 'audit');
    const events = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
      .flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf8').split('\n').filter(Boolean))
      .map((line) => JSON.parse(line));
    const created = events.find((e) => e.event === 'trust_grant.created' && e.result === 'created');
    assert.ok(created);
    assert.equal(created.confirmationMethod, 'interactive_tty_typed_phrase');
    assert.equal(created.createdBy, 'trust-test');
    assert.match(created.agentFingerprint, /^[a-f0-9]{64}$/);
    assert.match(created.routingFingerprint, /^[a-f0-9]{64}$/);
    assert.equal(created.routingPolicyVersion, 'trust-grant.test');
    assert.equal(created.prompt, undefined);
    assert.ok(events.some((e) => e.event === 'trust_grant.revoked' && e.result === 'revoked'));
    const used = events.find((e) => e.event === 'trust_grant.used' && e.grantId === grant.grantId && e.result === 'authorized');
    assert.ok(used);
    assert.ok(used.jobId);
    assert.equal(used.prompt, undefined);
    assert.ok(events.some((e) => e.event === 'trust_grant.denied' && e.result === 'denied'));
    assert.ok(events.some((e) => e.event === 'agent.started' && e.trustGrantId === grant.grantId && e.authMode === 'trust_grant'));
  });

  await client.stop();
}

async function main() {
  setupContext = setup();
  setupClientContext = { ...setupContext, env: baseEnv(setupContext) };
  await unitTests();
  await integrationTests(setupClientContext);
  for (const client of clients) { try { await client.stop(); } catch { /* noop */ } }
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  fs.writeFileSync(EVIDENCE, `${JSON.stringify({
    version: 'trust-grant',
    observedUtc: new Date().toISOString(),
    policyVersion: policy.version,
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
