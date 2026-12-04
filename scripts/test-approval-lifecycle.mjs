// Deterministic approval lifecycle acceptance harness.
//
// Uses a fake clock; no real TTL waits. Reproduces the observed failure:
// approve -> delayed execute must succeed within the bounded TTL, and a retry
// after consumption must report APPROVAL_ALREADY_CONSUMED, never reclassify the
// consumed record as expired.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ApprovalGate, MAX_APPROVAL_TTL_SECONDS } from '../gateway/lib/approvals.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const EVIDENCE = path.join(REPO, 'evidence', 'approval-lifecycle-acceptance.json');
const results = [];
const asyncChecks = [];

function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}

function checkAsync(name, fn) {
  asyncChecks.push(Promise.resolve()
    .then(fn)
    .then((detail) => {
      results.push({ name, status: 'PASS', detail: detail ?? null });
      console.log(`PASS  ${name}`);
    })
    .catch((error) => {
      results.push({ name, status: 'FAIL', detail: String(error.message || error) });
      console.log(`FAIL  ${name}: ${error.message}`);
    }));
}

function gate(ttlSeconds = 300) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-life-'));
  return { root, gate: new ApprovalGate(root, { ttlSeconds }) };
}

function request(g, now, overrides = {}) {
  return g.request({
    tool: 'agent.run',
    args: { project: 'eims', agentId: 'opencode', role: 'read_only', prompt: 'probe', cwd: 'scripts/agent-monitor' },
    operation: 'agent_run',
    target: 'eims:opencode:scripts/agent-monitor',
    summary: 'approval lifecycle probe',
    ...overrides
  }, { now });
}

const T0 = Date.parse('2026-11-17T18:55:08.996Z');

check('ttl.bounded_and_subsecond_for_tests', () => {
  assert.equal(new ApprovalGate(fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-max-')), { ttlSeconds: 999999 }).ttlSeconds, MAX_APPROVAL_TTL_SECONDS);
  assert.equal(new ApprovalGate(fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-small-')), { ttlSeconds: 0.2 }).ttlSeconds, 0.2);
});

check('lifecycle.pending_cannot_execute', () => {
  const { gate: g } = gate();
  const r = request(g, T0);
  const pending = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 1000 });
  assert.equal(pending.ok, false);
  assert.equal(pending.reason, 'APPROVAL_PENDING');
  assert.equal(g.read(r.id).status, 'pending');
});

check('incident.approve_then_delayed_execute_succeeds', () => {
  // First production incident: approved at +46 s, MCP repeat at +5 m 13 s.
  const { gate: g } = gate(1800);
  const r = request(g, T0);
  const decided = g.decide(r.id, 'approved', 'cli:--approve', { now: T0 + 46000 });
  assert.equal(decided.ok, true);
  const consumed = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 5 * 60000 + 13000 });
  assert.equal(consumed.ok, true);
  assert.equal(consumed.record.status, 'consumed');
  assert.equal(consumed.record.consumedAt, new Date(T0 + 5 * 60000 + 13000).toISOString());
});

check('incident.consumed_retry_after_expiry_is_not_expired', () => {
  // Second production incident: consume at +3 m, retry at +6 m. The retry must
  // report ALREADY_CONSUMED and must not overwrite the consumed record.
  const { gate: g } = gate(300);
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', 'cli:--approve', { now: T0 + 141000 }).ok, true);
  const first = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 171000 });
  assert.equal(first.ok, true);
  const consumedAt = first.record.consumedAt;
  const retry = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 360000 });
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'APPROVAL_ALREADY_CONSUMED');
  const record = g.read(r.id);
  assert.equal(record.status, 'consumed');
  assert.equal(record.consumedAt, consumedAt);
});

check('expiry.pending_and_approved_fail_closed', () => {
  const pendingGate = gate(300).gate;
  const pending = request(pendingGate, T0);
  const pendingExpired = pendingGate.consume(pending.id, pending.payloadHash, { target: pending.target, now: T0 + 300001 });
  assert.equal(pendingExpired.reason, 'APPROVAL_EXPIRED');
  assert.equal(pendingGate.read(pending.id).status, 'expired');

  const approvedGate = gate(300).gate;
  const approved = request(approvedGate, T0);
  assert.equal(approvedGate.decide(approved.id, 'approved', '', { now: T0 + 1000 }).ok, true);
  const approvedExpired = approvedGate.consume(approved.id, approved.payloadHash, { target: approved.target, now: T0 + 300001 });
  assert.equal(approvedExpired.reason, 'APPROVAL_EXPIRED');
  assert.equal(approvedGate.read(approved.id).status, 'expired');
});

check('expiry.boundary_is_inclusive', () => {
  const { gate: g } = gate(300);
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', '', { now: T0 }).ok, true);
  const exact = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 300000 });
  assert.equal(exact.ok, true);
});

check('binding.payload_mismatch_never_consumes', () => {
  const { gate: g } = gate();
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', '', { now: T0 }).ok, true);
  const wrong = g.consume(r.id, '0'.repeat(64), { target: r.target, now: T0 + 1000 });
  assert.equal(wrong.reason, 'APPROVAL_PAYLOAD_MISMATCH');
  assert.equal(g.read(r.id).status, 'approved');
  assert.equal(g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 2000 }).ok, true);
});

check('binding.target_mismatch_never_consumes', () => {
  const { gate: g } = gate();
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', '', { now: T0 }).ok, true);
  const wrong = g.consume(r.id, r.payloadHash, { target: 'eims:opencode:wrong', now: T0 + 1000 });
  assert.equal(wrong.reason, 'APPROVAL_TARGET_MISMATCH');
  assert.equal(g.read(r.id).status, 'approved');
});

check('state.denied_and_revoked_fail_closed', () => {
  const deniedGate = gate().gate;
  const denied = request(deniedGate, T0);
  assert.equal(deniedGate.decide(denied.id, 'denied', '', { now: T0 }).ok, true);
  assert.equal(deniedGate.consume(denied.id, denied.payloadHash, { target: denied.target, now: T0 + 1 }).reason, 'APPROVAL_DENIED');
  assert.equal(deniedGate.read(denied.id).status, 'denied');

  const revokedGate = gate().gate;
  const revoked = request(revokedGate, T0);
  assert.equal(revokedGate.decide(revoked.id, 'approved', '', { now: T0 }).ok, true);
  assert.equal(revokedGate.revoke(revoked.id, { now: T0 + 1 }).ok, true);
  assert.equal(revokedGate.consume(revoked.id, revoked.payloadHash, { target: revoked.target, now: T0 + 2 }).reason, 'APPROVAL_REVOKED');
  assert.equal(revokedGate.read(revoked.id).status, 'revoked');
});

check('state.terminal_states_are_immutable', () => {
  const { gate: g } = gate();
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', '', { now: T0 }).ok, true);
  assert.equal(g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 1 }).ok, true);
  const lateDecide = g.decide(r.id, 'denied', '', { now: T0 + 2 });
  assert.equal(lateDecide.reason, 'APPROVAL_ALREADY_CONSUMED');
  const lateRevoke = g.revoke(r.id, { now: T0 + 3 });
  assert.equal(lateRevoke.reason, 'APPROVAL_ALREADY_CONSUMED');
  assert.equal(g.read(r.id).status, 'consumed');
});

check('state.stale_approve_cannot_overwrite_approved', () => {
  const { gate: g } = gate();
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', '', { now: T0 }).ok, true);
  const second = g.decide(r.id, 'approved', '', { now: T0 + 1 });
  assert.equal(second.reason, 'APPROVAL_ALREADY_APPROVED');
  assert.equal(g.read(r.id).status, 'approved');
});

check('concurrency.single_winner', () => {
  const { gate: g } = gate();
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', '', { now: T0 }).ok, true);
  const first = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 1 });
  const second = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 1 });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'APPROVAL_ALREADY_CONSUMED');
});

check('expiry.subsecond_ttl', () => {
  const { gate: g } = gate(0.05);
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', '', { now: T0 }).ok, true);
  const expired = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 60 });
  assert.equal(expired.reason, 'APPROVAL_EXPIRED');
  assert.equal(g.read(r.id).status, 'expired');
});

check('expiry.decide_after_expiry_is_rejected', () => {
  const { gate: g } = gate(300);
  const r = request(g, T0);
  const late = g.decide(r.id, 'approved', '', { now: T0 + 300001 });
  assert.equal(late.ok, false);
  assert.equal(late.reason, 'APPROVAL_EXPIRED');
  assert.equal(g.read(r.id).status, 'expired');
});

check('state.preexisting_marker_fails_closed', () => {
  const { root, gate: g } = gate();
  const r = request(g, T0);
  assert.equal(g.decide(r.id, 'approved', '', { now: T0 }).ok, true);
  fs.writeFileSync(path.join(root, 'approvals', `${r.id}.lock`), '', 'utf8');
  const blocked = g.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 1 });
  assert.equal(blocked.reason, 'APPROVAL_ALREADY_CONSUMED');
  assert.equal(g.read(r.id).status, 'approved');
});

checkAsync('concurrency.multi_process_single_winner', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-multi-'));
  const g = new ApprovalGate(root, { ttlSeconds: 300 });
  const now = Date.now();
  const r = request(g, now);
  assert.equal(g.decide(r.id, 'approved', '', { now: now + 1 }).ok, true);
  const moduleUrl = new URL('../gateway/lib/approvals.mjs', import.meta.url).href;
  const childScript = path.join(root, 'consume-child.mjs');
  fs.writeFileSync(childScript, [
    `import { ApprovalGate } from ${JSON.stringify(moduleUrl)};`,
    'const [stateRoot, id, hash, target, at] = process.argv.slice(2);',
    'const gate = new ApprovalGate(stateRoot, { ttlSeconds: 300 });',
    'const result = gate.consume(id, hash, { target, now: Number(at) });',
    'process.stdout.write(JSON.stringify(result.ok ? { ok: true } : { ok: false, reason: result.reason }) + "\\n");'
  ].join('\n'), 'utf8');
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childScript, root, r.id, r.payloadHash, r.target, String(now + 2)], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`child exit ${code}: ${err}`));
      try { resolve(JSON.parse(out.trim())); } catch { reject(new Error(`bad child output: ${out}`)); }
    });
  });
  const results = await Promise.all([run(), run(), run(), run(), run()]);
  assert.equal(results.filter((item) => item.ok).length, 1);
  assert.equal(results.filter((item) => item.reason === 'APPROVAL_ALREADY_CONSUMED').length, 4);
  assert.equal(g.read(r.id).status, 'consumed');
});

check('restart.persisted_decision_is_visible', () => {
  const { root, gate: first } = gate();
  const r = request(first, T0);
  assert.equal(first.decide(r.id, 'approved', '', { now: T0 + 1 }).ok, true);
  const second = new ApprovalGate(root, { ttlSeconds: 300 });
  const consumed = second.consume(r.id, r.payloadHash, { target: r.target, now: T0 + 2 });
  assert.equal(consumed.ok, true);
  assert.equal(second.read(r.id).status, 'consumed');
});

check('ttl.policy_default_is_1800_and_max_3600', () => {
  const policy = JSON.parse(fs.readFileSync(path.join(REPO, 'gateway', 'policy.json'), 'utf8'));
  assert.equal(policy.approvalTtlSeconds, 1800);
  assert.equal(MAX_APPROVAL_TTL_SECONDS, 3600);
});

await Promise.all(asyncChecks);

const passed = results.filter((item) => item.status === 'PASS').length;
const failed = results.filter((item) => item.status === 'FAIL').length;
fs.writeFileSync(EVIDENCE, `${JSON.stringify({
  version: 'approval-lifecycle',
  observedUtc: new Date().toISOString(),
  policyTtlSeconds: 1800,
  maxTtlSeconds: MAX_APPROVAL_TTL_SECONDS,
  summary: { total: results.length, passed, failed },
  checks: results
}, null, 2)}\n`, 'utf8');
console.log(`\n${passed} passed, ${failed} failed`);
console.log(`Evidence: ${EVIDENCE}`);
if (failed > 0) process.exitCode = 1;
