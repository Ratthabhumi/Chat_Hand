// ALAP Phase B/C acceptance harness.
//
// Deterministic engine + lease tests, plus a real stdio gateway on a synthetic
// git workspace for Tier 1 and gateway-mediated Tier 2.
//
// Usage: node scripts/test-alap.mjs
// Writes evidence/alap-phase-bc.json and exits non-zero on failure.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { evaluatePolicy, DECISION } from '../gateway/lib/auto-approve.mjs';
import { LeaseStore } from '../gateway/lib/lease.mjs';
import { stableStringify, verifyChainFile, AuditLog, auditFilesInChainOrder } from '../gateway/lib/audit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const APPROVE = path.join(REPO, 'gateway', 'approve.mjs');
const POLICY = path.join(REPO, 'gateway', 'policy.json');
const EVIDENCE = path.join(REPO, 'evidence', 'alap-phase-bc.json');
const policy = JSON.parse(fs.readFileSync(POLICY, 'utf8'));

const ROOT = path.join(os.tmpdir(), `alap-${randomUUID()}`);
const WORKSPACE = path.join(ROOT, 'workspace');
const STATE = path.join(ROOT, 'state');
const HEALTH = path.join(STATE, 'health.url');
const SESSION_A = 'v1/alap-a';
const SESSION_B = 'v1/alap-b';

const results = [];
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

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function git(args) {
  const result = spawnSync('git', args, { cwd: WORKSPACE, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return String(result.stdout || '').trim();
}

function setupWorkspace() {
  fs.mkdirSync(path.join(WORKSPACE, 'src'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'gateway'), { recursive: true });
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, 'src', 'app.py'), 'def add(a, b):\n    return a + b\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'src', 'other.py'), 'VALUE = 1\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'src', 'partial1.py'), 'ONE = 1\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'src', 'partial2.py'), 'TWO = 2\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'docs', 'README.md'), '# synthetic\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'tests', 'test_sample.py'), 'def test_ok():\n    assert True\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, '.env'), 'SYNTHETIC=1\n', 'utf8');
  fs.writeFileSync(path.join(WORKSPACE, 'gateway', 'policy.json'), '{"version":999}\n', 'utf8');
  fs.mkdirSync(path.join(WORKSPACE, 'gateway', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, 'gateway', 'projects', 'eims.json'), '{"allowedAgents":[]}\n', 'utf8');
  git(['init', '-q']);
  git(['config', 'user.email', 'alap@example.invalid']);
  git(['config', 'user.name', 'ALAP Fixture']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'baseline']);
  fs.writeFileSync(HEALTH, 'http://127.0.0.1:9', 'utf8');
}

function startClient(session, { stateDir = STATE, env = {} } = {}) {
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: {
      ...process.env,
      CHATHAND_WORKSPACE: WORKSPACE,
      CHATHAND_STATE_DIR: stateDir,
      CHATHAND_POLICY: POLICY,
      CHATHAND_TUNNEL_HEALTH_FILE: HEALTH,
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
    const message = await rpc('tools/call', { name, arguments: args, _meta: { 'openai/session': session } });
    if (message.error) throw new Error(message.error.message);
    return message.result;
  };
  return { child, rpc, call };
}

function approve(approvalId) {
  const result = spawnSync(process.execPath, [APPROVE, approvalId, '--approve', '--state-dir', STATE], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`approval failed: ${result.stderr}`);
}

async function stopClient(client) {
  if (!client || !client.child || client.child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { client.child.kill(); } catch { /* noop */ }
      resolve();
    }, 4000);
    client.child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { client.child.stdin.end(); } catch { clearTimeout(timer); resolve(); }
  });
}

function mode(value) {
  fs.writeFileSync(path.join(STATE, 'auto-approve.json'), JSON.stringify({ mode: value, policyVersion: policy.version }), { encoding: 'utf8', mode: 0o600 });
}

function auditRecords() {
  const dir = path.join(STATE, 'audit');
  const file = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort().pop();
  return fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function leaseFixture(store, overrides = {}) {
  const head = git(['rev-parse', 'HEAD']);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  return store.create({
    projectId: 'eims',
    workspaceRealPath: fs.realpathSync.native(WORKSPACE),
    branch,
    head,
    agentId: 'claude_code',
    role: 'writer',
    paths: ['src'],
    operations: ['apply_patch'],
    minutes: 30,
    maxFiles: 20,
    maxDiffBytes: 1024 * 1024,
    ...overrides
  });
}

async function waitTerminal(client, jobId) {
  for (let index = 0; index < 60; index += 1) {
    const result = await client.call('workspace.job_status', { jobId });
    if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
    const job = result.structuredContent?.job;
    if (job && ['passed', 'failed', 'timed_out'].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('job did not finish');
}

async function main() {
  setupWorkspace();
  const store = new LeaseStore(STATE, { policyVersion: policy.version });

  // --- Engine unit tests -----------------------------------------------------
  const commandFacts = (overrides = {}) => ({
    project: { id: 'eims', workspace: WORKSPACE },
    command: {
      commandId: 'git_status',
      executable: 'C:\\Program Files\\Git\\cmd\\git.exe',
      args: ['status', '--porcelain'],
      expectedArgs: ['status', '--porcelain'],
      cwd: WORKSPACE,
      readOnly: true,
      exposed: true,
      ...overrides
    }
  });
  const patchFacts = (overrides = {}) => ({
    project: { id: 'eims', workspace: WORKSPACE },
    patches: [{ relative: 'src/app.py', bytesAfter: 100 }],
    totalBytes: 100,
    repo: { workspaceRealPath: fs.realpathSync.native(WORKSPACE), branch: git(['rev-parse', '--abbrev-ref', 'HEAD']), head: git(['rev-parse', 'HEAD']) },
    ...overrides
  });

  await check('engine.manual_requires_approval', () => {
    assert.equal(evaluatePolicy({ mode: 'manual', policyVersion: policy.version, operation: 'run_command', facts: commandFacts() }).decision, DECISION.REQUIRE_LOCAL_APPROVAL);
    assert.equal(evaluatePolicy({ mode: 'manual', policyVersion: policy.version, operation: 'apply_patch', facts: patchFacts() }).decision, DECISION.REQUIRE_LOCAL_APPROVAL);
    assert.equal(evaluatePolicy({ mode: 'manual', policyVersion: policy.version, operation: 'agent_run', facts: { project: { id: 'eims' } } }).decision, DECISION.REQUIRE_LOCAL_APPROVAL);
  });

  await check('engine.tier1_exact_git_only', () => {
    assert.equal(evaluatePolicy({ mode: 'tier1', policyVersion: policy.version, operation: 'run_command', facts: commandFacts() }).decision, DECISION.ALLOW_AUTO);
    assert.equal(evaluatePolicy({ mode: 'tier1', policyVersion: policy.version, operation: 'run_command', facts: commandFacts({ commandId: 'focused_tests', readOnly: false, expectedArgs: ['x'] }) }).decision, DECISION.DENY);
    assert.equal(evaluatePolicy({ mode: 'tier1', policyVersion: policy.version, operation: 'run_command', facts: commandFacts({ args: ['status', '--short'] }) }).decision, DECISION.DENY);
  });

  await check('engine.tests_require_isolation', () => {
    assert.equal(evaluatePolicy({ mode: 'tier1', policyVersion: policy.version, operation: 'run_tests', facts: { project: { id: 'eims' }, testIsolation: { verified: false } } }).decision, DECISION.REQUIRE_LOCAL_APPROVAL);
    assert.equal(evaluatePolicy({ mode: 'tier1', policyVersion: policy.version, operation: 'run_tests', facts: { project: { id: 'eims' }, testIsolation: { verified: true } } }).decision, DECISION.ALLOW_AUTO);
  });

  await check('engine.hard_deny_security_path', () => {
    const lease = leaseFixture(store);
    const decision = evaluatePolicy({
      mode: 'tier2', policyVersion: policy.version, operation: 'apply_patch',
      facts: patchFacts({ patches: [{ relative: 'gateway/policy.json', bytesAfter: 10 }] }), lease
    });
    assert.equal(decision.decision, DECISION.DENY);
    assert.equal(decision.reasonCode, 'HARD_DENY_SECURITY_PATH');
  });

  await check('engine.hard_deny_projects_json', () => {
    const lease = leaseFixture(store);
    const decision = evaluatePolicy({
      mode: 'tier2', policyVersion: policy.version, operation: 'apply_patch',
      facts: patchFacts({ patches: [{ relative: 'gateway/projects/eims.json', bytesAfter: 10 }] }), lease
    });
    assert.equal(decision.decision, DECISION.DENY);
    assert.equal(decision.reasonCode, 'HARD_DENY_SECURITY_PATH');
  });

  await check('engine.lease_scope_and_limits', () => {
    const lease = leaseFixture(store);
    assert.equal(evaluatePolicy({ mode: 'tier2', policyVersion: policy.version, operation: 'apply_patch', facts: patchFacts(), lease }).decision, DECISION.ALLOW_SCOPED);
    assert.equal(evaluatePolicy({ mode: 'tier2', policyVersion: policy.version, operation: 'apply_patch', facts: patchFacts({ patches: [{ relative: 'docs/README.md', bytesAfter: 10 }] }), lease }).reasonCode, 'LEASE_PATH_OUTSIDE_SCOPE');
    assert.equal(evaluatePolicy({ mode: 'tier2', policyVersion: policy.version, operation: 'apply_patch', facts: patchFacts({ totalBytes: 2000000 }), lease }).reasonCode, 'LEASE_SIZE_LIMIT');
    assert.equal(evaluatePolicy({ mode: 'manual', policyVersion: policy.version, operation: 'apply_patch', facts: patchFacts(), lease }).reasonCode, 'LEASE_TIER_DISABLED');
  });

  await check('engine.agent_run_never_scoped', () => {
    const lease = leaseFixture(store);
    assert.equal(evaluatePolicy({ mode: 'tier2', policyVersion: policy.version, operation: 'agent_run', facts: { project: { id: 'eims' } }, lease }).decision, DECISION.DENY);
    assert.equal(evaluatePolicy({ mode: 'tier2', policyVersion: policy.version, operation: 'agent_run', facts: { project: { id: 'eims' } } }).decision, DECISION.REQUIRE_LOCAL_APPROVAL);
  });

  await check('engine.lease_integrity_and_revocation', () => {
    const lease = leaseFixture(store);
    assert.equal(evaluatePolicy({ mode: 'tier2', policyVersion: policy.version, operation: 'apply_patch', facts: patchFacts(), leaseError: 'LEASE_REVOKED' }).decision, DECISION.DENY);
    assert.equal(evaluatePolicy({ mode: 'tier2', policyVersion: policy.version, operation: 'apply_patch', facts: patchFacts(), leaseError: 'LEASE_INTEGRITY_FAILED' }).decision, DECISION.DENY);
  });

  // --- Lease store unit tests ------------------------------------------------
  await check('lease.create_verify', () => {
    const lease = leaseFixture(store);
    const verified = store.verify(lease.leaseId, { policyVersion: policy.version });
    assert.equal(verified.ok, true);
    assert.equal(verified.lease.paths[0], 'src');
  });

  await check('lease.tamper_detected', () => {
    const lease = leaseFixture(store);
    const file = path.join(STATE, 'leases', `${lease.leaseId}.json`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.paths = ['src', 'docs'];
    fs.writeFileSync(file, JSON.stringify(record), 'utf8');
    assert.equal(store.verify(lease.leaseId, { policyVersion: policy.version }).reason, 'LEASE_INTEGRITY_FAILED');
  });

  await check('lease.expiry_enforced', () => {
    const lease = leaseFixture(store, { minutes: 1 });
    assert.equal(store.verify(lease.leaseId, { policyVersion: policy.version, now: lease.expiresAtMs + 1 }).reason, 'LEASE_EXPIRED');
  });

  await check('lease.revoke_and_policy_drift', () => {
    const lease = leaseFixture(store);
    assert.equal(store.verify(lease.leaseId, { policyVersion: 999 }).reason, 'LEASE_POLICY_VERSION_MISMATCH');
    store.revoke(lease.leaseId);
    assert.equal(store.verify(lease.leaseId, { policyVersion: policy.version }).reason, 'LEASE_REVOKED');
  });

  await check('lease.scope_traversal_rejected', () => {
    assert.throws(() => leaseFixture(store, { paths: ['../outside'] }), /LEASE_SCOPE_INVALID/);
  });

  await check('lease.security_scope_rejected', () => {
    assert.throws(() => leaseFixture(store, { paths: ['gateway'] }), /LEASE_SCOPE_HARD_DENIED/);
    assert.throws(() => leaseFixture(store, { paths: ['scripts'] }), /LEASE_SCOPE_HARD_DENIED/);
  });

  await check('lease.revoke_wins_over_stale_record_use', () => {
    const first = new LeaseStore(STATE, { policyVersion: policy.version });
    const second = new LeaseStore(STATE, { policyVersion: policy.version });
    const lease = leaseFixture(first, { maxApplies: 2 });
    assert.equal(first.recordUse(lease.leaseId).ok, true);
    assert.equal(second.recordUse(lease.leaseId).ok, true);
    assert.equal(second.recordUse(lease.leaseId).reason, 'LEASE_APPLY_LIMIT');
    first.revoke(lease.leaseId);
    assert.equal(second.recordUse(lease.leaseId).reason, 'LEASE_REVOKED');
    assert.ok(first.get(lease.leaseId).revokedAt);
  });

  await check('audit.concurrent_instances_chain', () => {
    const dir = path.join(ROOT, 'audit-multi');
    fs.mkdirSync(dir, { recursive: true });
    const first = new AuditLog(dir);
    const second = new AuditLog(dir);
    for (let index = 0; index < 10; index += 1) {
      first.record({ event: 'a', index });
      second.record({ event: 'b', index });
    }
    let previous = null;
    let records = 0;
    for (const file of auditFilesInChainOrder(path.join(dir, 'audit'))) {
      const result = verifyChainFile(file, previous);
      assert.equal(result.ok, true, JSON.stringify(result));
      previous = result.lastHash;
      records += result.count;
    }
    assert.equal(records, 20);
    const head = JSON.parse(fs.readFileSync(path.join(dir, 'audit', 'chain.head'), 'utf8'));
    assert.equal(head.hash, previous);
  });

  await check('audit.stale_lock_recovered', () => {
    const dir = path.join(ROOT, 'audit-stale');
    fs.mkdirSync(path.join(dir, 'audit'), { recursive: true });
    const lock = path.join(dir, 'audit', 'audit.chain.lock');
    fs.writeFileSync(lock, 'stale-owner', 'utf8');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    const log = new AuditLog(dir);
    log.record({ event: 'stale-recovered' });
    const files = auditFilesInChainOrder(path.join(dir, 'audit'));
    assert.equal(verifyChainFile(files[0], null).ok, true);
  });

  await check('audit.multi_process_chain', async () => {
    const dir = path.join(ROOT, 'audit-processes');
    fs.mkdirSync(dir, { recursive: true });
    const moduleUrl = new URL('../gateway/lib/audit.mjs', import.meta.url).href;
    const script = path.join(ROOT, 'audit-child.mjs');
    fs.writeFileSync(script, [
      `import { AuditLog } from ${JSON.stringify(moduleUrl)};`,
      'const log = new AuditLog(process.argv[2]);',
      'for (let i = 0; i < 25; i += 1) log.record({ event: \'proc\', pid: process.pid, i });'
    ].join('\n'), 'utf8');
    const run = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, dir], { stdio: 'ignore' });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}`))));
    });
    await Promise.all([run(), run()]);
    let previous = null;
    let records = 0;
    for (const file of auditFilesInChainOrder(path.join(dir, 'audit'))) {
      const result = verifyChainFile(file, previous);
      assert.equal(result.ok, true, JSON.stringify(result));
      previous = result.lastHash;
      records += result.count;
    }
    assert.equal(records, 50);
  });

  await check('audit.fallback_restart_resumes', () => {
    const dir = path.join(ROOT, 'audit-fallback');
    fs.mkdirSync(dir, { recursive: true });
    const log = new AuditLog(dir);
    log.record({ event: 'r1' });
    const today = new Date().toISOString().slice(0, 10);
    const fallback = path.join(dir, 'audit', `audit-${today}-fallback-1.jsonl`);
    log.file = fallback;
    log.fallbackPinned = true;
    log.record({ event: 'r2' });
    const restarted = new AuditLog(dir);
    restarted.record({ event: 'r3' });
    assert.equal(path.basename(restarted.file), path.basename(fallback));
    let previous = null;
    let records = 0;
    for (const file of auditFilesInChainOrder(path.join(dir, 'audit'))) {
      const result = verifyChainFile(file, previous);
      assert.equal(result.ok, true, JSON.stringify(result));
      previous = result.lastHash;
      records += result.count;
    }
    assert.equal(records, 3);
  });

  await check('audit.corrupt_head_fails_closed', () => {
    const dir = path.join(ROOT, 'audit-corrupt');
    fs.mkdirSync(dir, { recursive: true });
    const log = new AuditLog(dir);
    log.record({ event: 'r1' });
    const head = path.join(dir, 'audit', 'chain.head');
    const original = fs.readFileSync(head, 'utf8');
    fs.writeFileSync(head, '{bad', 'utf8');
    const restarted = new AuditLog(dir);
    assert.throws(() => restarted.record({ event: 'r2' }), /AUDIT_CHAIN_HEAD_INVALID/);
    fs.writeFileSync(head, original, 'utf8');
    fs.rmSync(head);
    const missing = new AuditLog(dir);
    assert.throws(() => missing.record({ event: 'r3' }), /AUDIT_CHAIN_HEAD_INVALID/);
  });

  await check('audit.head_lag_heals', () => {
    const dir = path.join(ROOT, 'audit-lag');
    fs.mkdirSync(dir, { recursive: true });
    const log = new AuditLog(dir);
    log.record({ event: 'r1' });
    const auditDir = path.join(dir, 'audit');
    const file = path.join(auditDir, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    const base = { ts: new Date().toISOString(), auditId: randomUUID(), event: 'r2' };
    const normalized = JSON.parse(JSON.stringify(base));
    const prevHash = last.recordHash;
    const recordHash = createHash('sha256').update(`${prevHash}|${stableStringify(normalized)}`).digest('hex');
    fs.appendFileSync(file, `${JSON.stringify({ ...normalized, prevHash, recordHash })}\n`, 'utf8');
    const restarted = new AuditLog(dir);
    restarted.record({ event: 'r3' });
    const head = JSON.parse(fs.readFileSync(path.join(auditDir, 'chain.head'), 'utf8'));
    let previous = null;
    let records = 0;
    for (const entry of auditFilesInChainOrder(auditDir)) {
      const result = verifyChainFile(entry, previous);
      assert.equal(result.ok, true, JSON.stringify(result));
      previous = result.lastHash;
      records += result.count;
    }
    assert.equal(records, 3);
    assert.equal(head.hash, previous);
  });

  await check('audit.cross_file_head_lag_heals', () => {
    const dir = path.join(ROOT, 'audit-lag-cross');
    fs.mkdirSync(dir, { recursive: true });
    const log = new AuditLog(dir);
    log.record({ event: 'r1' });
    const auditDir = path.join(dir, 'audit');
    const primary = path.join(auditDir, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
    const lines = fs.readFileSync(primary, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    const fallback = path.join(auditDir, `audit-${new Date().toISOString().slice(0, 10)}-fallback-1.jsonl`);
    const base = { ts: new Date().toISOString(), auditId: randomUUID(), event: 'r2' };
    const normalized = JSON.parse(JSON.stringify(base));
    const prevHash = last.recordHash;
    const recordHash = createHash('sha256').update(`${prevHash}|${stableStringify(normalized)}`).digest('hex');
    fs.writeFileSync(fallback, `${JSON.stringify({ ...normalized, prevHash, recordHash })}\n`, 'utf8');
    const restarted = new AuditLog(dir);
    restarted.record({ event: 'r3' });
    assert.equal(path.basename(restarted.file), path.basename(fallback));
    let previous = null;
    let records = 0;
    for (const entry of auditFilesInChainOrder(auditDir)) {
      const result = verifyChainFile(entry, previous);
      assert.equal(result.ok, true, JSON.stringify(result));
      previous = result.lastHash;
      records += result.count;
    }
    assert.equal(records, 3);
    const head = JSON.parse(fs.readFileSync(path.join(auditDir, 'chain.head'), 'utf8'));
    assert.equal(head.file, path.basename(fallback));
    assert.equal(head.hash, previous);
  });

  await check('lease.multi_process_contention', async () => {
    const lease = leaseFixture(store, { maxApplies: 5 });
    const moduleUrl = new URL('../gateway/lib/lease.mjs', import.meta.url).href;
    const script = path.join(ROOT, 'lease-child.mjs');
    fs.writeFileSync(script, [
      `import { LeaseStore } from ${JSON.stringify(moduleUrl)};`,
      'const [state, id, mode, version] = process.argv.slice(2);',
      'const store = new LeaseStore(state, { policyVersion: Number(version) });',
      'if (mode === \'revoke\') {',
      '  await new Promise((resolve) => setTimeout(resolve, 5));',
      '  store.revoke(id);',
      '} else {',
      '  for (let i = 0; i < 20; i += 1) { try { store.recordUse(id); } catch { /* contention */ } }',
      '}',
      'process.exit(0);'
    ].join('\n'), 'utf8');
    const run = (mode) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, STATE, lease.leaseId, mode, String(policy.version)], { stdio: 'ignore' });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}`))));
    });
    await Promise.all([run('use'), run('revoke')]);
    const record = store.get(lease.leaseId);
    assert.ok(record.revokedAt);
    assert.ok(Number(record.uses || 0) <= 5);
  });

  await check('lease.stale_lock_recovered', () => {
    const lease = leaseFixture(store);
    const lock = path.join(STATE, 'leases', `${lease.leaseId}.json.lock`);
    fs.writeFileSync(lock, 'stale-owner', 'utf8');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    assert.equal(store.recordUse(lease.leaseId).ok, true);
  });

  await check('cli.lease_create_binds_head', () => {
    const cli = path.join(REPO, 'gateway', 'local-control.mjs');
    const result = spawnSync(process.execPath, [
      cli, 'lease', 'create', '--project', 'eims', '--agent', 'claude_code', '--role', 'writer',
      '--scope', 'src', '--minutes', '5', '--yes', '--state-dir', STATE
    ], {
      encoding: 'utf8',
      env: { ...process.env, CHATHAND_WORKSPACE: WORKSPACE, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: POLICY }
    });
    assert.equal(result.status, 0, result.stderr);
    const match = /Lease created: ([a-f0-9-]{36})/.exec(result.stdout);
    assert.ok(match, result.stdout);
    const record = store.get(match[1]);
    assert.equal(record.baselineHead, git(['rev-parse', 'HEAD']));
    assert.ok(record.repoIdentity.endsWith(`|${git(['rev-parse', 'HEAD'])}`));
    store.revoke(match[1]);
  });

  // --- Real gateway integration ---------------------------------------------
  mode('tier1');
  const a = startClient(SESSION_A);
  await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'alap', version: '1' } });

  await check('gateway.tier1_git_auto', async () => {
    const result = await a.call('workspace.run_command', { commandId: 'git_status' });
    assert.equal(result.structuredContent.status, 'started');
    assert.equal(result.structuredContent.authorization, 'auto_tier1');
    assert.ok(result.structuredContent.decisionId);
    const job = await waitTerminal(a, result.structuredContent.jobId);
    assert.equal(job.status, 'passed');
  });

  await check('gateway.tier1_patch_still_manual', async () => {
    const file = path.join(WORKSPACE, 'src', 'app.py');
    const before = fs.readFileSync(file);
    const result = await a.call('workspace.apply_patch', {
      summary: 'tier1 patch must require approval',
      patches: [{ path: 'src/app.py', expectedSha256: sha256(before), oldText: 'return a + b', newText: 'return a + b + 0' }]
    });
    assert.equal(result.structuredContent.status, 'approval_required');
    assert.equal(fs.readFileSync(file).equals(before), true);
  });

  mode('tier2');
  await check('gateway.tier2_lease_patch_applies', async () => {
    const lease = leaseFixture(store);
    const file = path.join(WORKSPACE, 'src', 'app.py');
    const before = fs.readFileSync(file);
    const result = await a.call('workspace.apply_patch', {
      summary: 'scoped lease patch',
      lease_id: lease.leaseId,
      patches: [{ path: 'src/app.py', expectedSha256: sha256(before), oldText: 'return a + b', newText: 'return b + a' }]
    });
    assert.equal(result.structuredContent.status, 'applied');
    assert.equal(result.structuredContent.authorization, 'scoped_lease');
    assert.equal(result.structuredContent.leaseId, lease.leaseId);
    assert.match(fs.readFileSync(file, 'utf8'), /return b \+ a/);
  });

  await check('gateway.tier2_apply_limit', async () => {
    const lease = leaseFixture(store, { maxApplies: 1 });
    const app = path.join(WORKSPACE, 'src', 'app.py');
    const other = path.join(WORKSPACE, 'src', 'other.py');
    const appBefore = fs.readFileSync(app);
    const otherBefore = fs.readFileSync(other);
    const first = await a.call('workspace.apply_patch', {
      summary: 'first apply consumes the only slot',
      lease_id: lease.leaseId,
      patches: [{ path: 'src/app.py', expectedSha256: sha256(appBefore), oldText: 'return b + a', newText: 'return a + b' }]
    });
    assert.equal(first.structuredContent.status, 'applied');
    const second = await a.call('workspace.apply_patch', {
      summary: 'second apply must be denied',
      lease_id: lease.leaseId,
      patches: [{ path: 'src/other.py', expectedSha256: sha256(otherBefore), oldText: 'VALUE = 1', newText: 'VALUE = 2' }]
    });
    assert.equal(second.isError, true);
    assert.equal(second.structuredContent.code, 'LEASE_APPLY_LIMIT');
    assert.equal(fs.readFileSync(other).equals(otherBefore), true);
  });

  await check('gateway.tier2_partial_apply_atomic', async () => {
    const lease = leaseFixture(store);
    const first = path.join(WORKSPACE, 'src', 'partial1.py');
    const second = path.join(WORKSPACE, 'src', 'partial2.py');
    const firstBefore = fs.readFileSync(first);
    const secondBefore = fs.readFileSync(second);
    const result = await a.call('workspace.apply_patch', {
      summary: 'second precondition is stale',
      lease_id: lease.leaseId,
      patches: [
        { path: 'src/partial1.py', expectedSha256: sha256(firstBefore), oldText: 'ONE = 1', newText: 'ONE = 11' },
        { path: 'src/partial2.py', expectedSha256: '0'.repeat(64), oldText: 'TWO = 2', newText: 'TWO = 22' }
      ]
    });
    assert.equal(result.isError, true);
    assert.ok(['PATCH_PRECONDITION_FAILED', 'PATCH_PRECONDITION_CHANGED'].includes(result.structuredContent.code));
    assert.equal(fs.readFileSync(first).equals(firstBefore), true);
    assert.equal(fs.readFileSync(second).equals(secondBefore), true);
  });

  await check('gateway.tier2_projects_json_hard_deny', async () => {
    const lease = leaseFixture(store);
    const file = path.join(WORKSPACE, 'gateway', 'projects', 'eims.json');
    const before = fs.readFileSync(file);
    const result = await a.call('workspace.apply_patch', {
      summary: 'project policy file',
      lease_id: lease.leaseId,
      patches: [{ path: 'gateway/projects/eims.json', expectedSha256: sha256(before), oldText: '{"allowedAgents":[]}', newText: '{"allowedAgents":["x"]}' }]
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'HARD_DENY_SECURITY_PATH');
    assert.equal(fs.readFileSync(file).equals(before), true);
  });

  await check('gateway.tier2_outside_scope_denied', async () => {
    const lease = leaseFixture(store);
    const file = path.join(WORKSPACE, 'docs', 'README.md');
    const before = fs.readFileSync(file);
    const result = await a.call('workspace.apply_patch', {
      summary: 'outside scope',
      lease_id: lease.leaseId,
      patches: [{ path: 'docs/README.md', expectedSha256: sha256(before), oldText: '# synthetic', newText: '# changed' }]
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'LEASE_PATH_OUTSIDE_SCOPE');
    assert.equal(fs.readFileSync(file).equals(before), true);
  });

  await check('gateway.tier2_hard_deny_path', async () => {
    const lease = leaseFixture(store);
    const file = path.join(WORKSPACE, 'gateway', 'policy.json');
    const before = fs.readFileSync(file);
    const result = await a.call('workspace.apply_patch', {
      summary: 'security path',
      lease_id: lease.leaseId,
      patches: [{ path: 'gateway/policy.json', expectedSha256: sha256(before), oldText: '{"version":999}', newText: '{"version":1000}' }]
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'HARD_DENY_SECURITY_PATH');
    assert.equal(fs.readFileSync(file).equals(before), true);
  });

  await check('gateway.tier2_revoked_denied', async () => {
    const lease = leaseFixture(store);
    store.revoke(lease.leaseId);
    const file = path.join(WORKSPACE, 'src', 'app.py');
    const before = fs.readFileSync(file);
    const result = await a.call('workspace.apply_patch', {
      summary: 'revoked lease',
      lease_id: lease.leaseId,
      patches: [{ path: 'src/app.py', expectedSha256: sha256(before), oldText: 'return a + b', newText: 'return a + b + 1' }]
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'LEASE_REVOKED');
    assert.equal(fs.readFileSync(file).equals(before), true);
  });

  await check('gateway.tier2_branch_mismatch_denied', async () => {
    const lease = leaseFixture(store, { branch: 'not-this-branch' });
    const file = path.join(WORKSPACE, 'src', 'app.py');
    const before = fs.readFileSync(file);
    const result = await a.call('workspace.apply_patch', {
      summary: 'branch mismatch',
      lease_id: lease.leaseId,
      patches: [{ path: 'src/app.py', expectedSha256: sha256(before), oldText: 'return a + b', newText: 'return a + b + 1' }]
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'LEASE_BRANCH_MISMATCH');
  });

  await check('gateway.manual_mode_lease_disabled', async () => {
    mode('manual');
    const lease = leaseFixture(store);
    const file = path.join(WORKSPACE, 'src', 'app.py');
    const before = fs.readFileSync(file);
    const result = await a.call('workspace.apply_patch', {
      summary: 'manual mode lease',
      lease_id: lease.leaseId,
      patches: [{ path: 'src/app.py', expectedSha256: sha256(before), oldText: 'return a + b', newText: 'return a + b + 1' }]
    });
    assert.equal(result.structuredContent.status, 'approval_required');
  });

  await check('gateway.cross_session_job_status_denied', async () => {
    mode('tier1');
    const started = await a.call('workspace.run_command', { commandId: 'git_status' });
    const jobId = started.structuredContent.jobId;
    const b = startClient(SESSION_B);
    await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'alap-b', version: '1' } });
    const denied = await b.call('workspace.job_status', { jobId });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.code, 'SESSION_SCOPE_DENIED');
    const ask = await b.call('workspace.job_status', { jobId, cross_session: true });
    assert.equal(ask.structuredContent.status, 'approval_required');
    approve(ask.structuredContent.approvalId);
    const allowed = await b.call('workspace.job_status', { jobId, cross_session: true, approval_id: ask.structuredContent.approvalId });
    assert.equal(allowed.isError, false);
    await stopClient(b);
  });

  await check('gateway.cross_session_cancel_denied', async () => {
    const jobId = randomUUID();
    fs.mkdirSync(path.join(STATE, 'jobs', 'eims'), { recursive: true });
    const record = {
      jobId,
      projectId: 'eims',
      kind: 'agent',
      agentId: 'claude_code',
      role: 'read_only',
      status: 'running',
      hostSessionId: 'v1/other',
      startedAt: new Date().toISOString(),
      scope: [],
      runnerPid: null
    };
    fs.writeFileSync(path.join(STATE, 'jobs', 'eims', `${jobId}.json`), JSON.stringify(record, null, 2), 'utf8');
    const denied = await a.call('agent.cancel', { jobId });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.code, 'SESSION_SCOPE_DENIED');
    const ask = await a.call('agent.cancel', { jobId, cross_session: true });
    assert.equal(ask.structuredContent.status, 'approval_required');
  });

  await check('gateway.kill_switch_forces_manual', async () => {
    const state2 = path.join(ROOT, 'state2');
    fs.mkdirSync(state2, { recursive: true });
    const store2 = new LeaseStore(state2, { policyVersion: policy.version });
    const lease = store2.create({
      projectId: 'eims',
      workspaceRealPath: fs.realpathSync.native(WORKSPACE),
      branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
      head: git(['rev-parse', 'HEAD']),
      agentId: 'claude_code',
      role: 'writer',
      paths: ['src'],
      operations: ['apply_patch'],
      minutes: 30
    });
    fs.writeFileSync(path.join(state2, 'auto-approve.json'), JSON.stringify({ mode: 'tier2', policyVersion: policy.version }), 'utf8');
    const c = startClient(SESSION_A, { stateDir: state2, env: { CHATHAND_AUTO_APPROVE: '0' } });
    await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'alap-kill', version: '1' } });
    const file = path.join(WORKSPACE, 'src', 'app.py');
    const before = fs.readFileSync(file);
    const result = await c.call('workspace.apply_patch', {
      summary: 'kill switch must force manual',
      lease_id: lease.leaseId,
      patches: [{ path: 'src/app.py', expectedSha256: sha256(before), oldText: 'return a + b', newText: 'return a + b + 1' }]
    });
    assert.equal(result.structuredContent.status, 'approval_required');
    assert.equal(fs.readFileSync(file).equals(before), true);
    await stopClient(c);
  });

  await check('gateway.restart_keeps_lease_integrity', async () => {
    mode('tier2');
    const lease = leaseFixture(store);
    await stopClient(a);
    const d = startClient(SESSION_A);
    await d.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'alap-restart', version: '1' } });
    const file = path.join(WORKSPACE, 'src', 'app.py');
    const before = fs.readFileSync(file);
    const result = await d.call('workspace.apply_patch', {
      summary: 'lease survives gateway restart',
      lease_id: lease.leaseId,
      patches: [{ path: 'src/app.py', expectedSha256: sha256(before), oldText: 'return a + b', newText: 'return b + a' }]
    });
    assert.equal(result.structuredContent.status, 'applied');
    assert.equal(result.structuredContent.authorization, 'scoped_lease');
    await stopClient(d);
  });

  await check('gateway.audit_hash_chain', async () => {
    const records = auditRecords();
    let previous = null;
    for (const record of records) {
      assert.equal(record.prevHash, previous, `prevHash mismatch at ${record.auditId}`);
      const { prevHash, recordHash, ...base } = record;
      const expected = createHash('sha256').update(`${previous || ''}|${stableStringify(base)}`).digest('hex');
      assert.equal(recordHash, expected, `recordHash mismatch at ${record.auditId}`);
      previous = recordHash;
    }
    assert.ok(records.length > 5);
  });

  await check('gateway.audit_tamper_detected', () => {
    const records = auditRecords();
    const dir = path.join(STATE, 'audit');
    const name = fs.readdirSync(dir).filter((entry) => entry.endsWith('.jsonl')).sort().pop();
    const lines = fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n');
    const index = Math.floor(lines.length / 2);
    const tampered = JSON.parse(lines[index]);
    tampered.result = 'tampered';
    lines[index] = JSON.stringify(tampered);
    const temp = path.join(ROOT, 'tampered-audit.jsonl');
    fs.writeFileSync(temp, `${lines.join('\n')}\n`, 'utf8');
    const result = verifyChainFile(temp, records[0].prevHash);
    assert.equal(result.ok, false);
    assert.match(result.reason, /AUDIT_(HASH|CHAIN)_MISMATCH/);
  });

  await check('cli.audit_verify', () => {
    const cli = path.join(REPO, 'gateway', 'local-control.mjs');
    const result = spawnSync(process.execPath, [cli, 'audit', 'verify', '--state-dir', STATE], {
      encoding: 'utf8',
      env: { ...process.env, CHATHAND_STATE_DIR: STATE, CHATHAND_POLICY: POLICY }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /"ok": true/);
  });

  await stopClient(a);

  const passed = results.filter((item) => item.status === 'PASS').length;
  const failed = results.filter((item) => item.status === 'FAIL').length;
  const evidence = {
    version: 'alap-phase-bc',
    observedUtc: new Date().toISOString(),
    modeDefault: 'manual',
    tier2: 'gateway-mediated apply_patch only',
    summary: { total: results.length, passed, failed },
    checks: results
  };
  fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`\n${passed} passed, ${failed} failed`);
  console.log(`Evidence: ${EVIDENCE}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('Harness crashed:', error);
  process.exitCode = 1;
});
