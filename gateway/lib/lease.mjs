// Local-only scoped lease store for ALAP Tier 2.
//
// A lease is created only by a human running gateway/local-control.mjs. It is
// an HMAC-signed record bound to project, canonical workspace, branch, HEAD,
// agent, role, exact path scope, operations, limits and policy version.
//
// HMAC gives integrity against accidental edits and casual tampering. It is NOT
// an OS boundary: a process running as the same Windows user can read the key.
// That residual risk is documented in docs/AUTO_LOCAL_APPROVE.md.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { stableStringify } from './audit.mjs';
import { isHardDeniedPath } from './auto-approve.mjs';

const ID_RE = /^[a-f0-9-]{36}$/;
const MAX_MINUTES = 60;
const DEFAULT_MINUTES = 30;

function canonical(record) {
  const { hmac, ...rest } = record;
  return stableStringify(rest);
}

function sign(key, record) {
  return crypto.createHmac('sha256', key).update(canonical(record)).digest('hex');
}

function sameHex(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function atomicWrite(file, record) {
  const temp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(temp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

function assertRelativeScope(entry) {
  const value = String(entry || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!value || value.includes('..') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new Error('LEASE_SCOPE_INVALID');
  }
  if (isHardDeniedPath(value)) throw new Error('LEASE_SCOPE_HARD_DENIED');
  return value;
}

export class LeaseStore {
  constructor(stateDir, { policyVersion } = {}) {
    this.dir = path.join(stateDir, 'leases');
    this.keyPath = path.join(stateDir, 'auto-approve.key');
    this.policyVersion = policyVersion;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  _key() {
    if (fs.existsSync(this.keyPath)) {
      const hex = fs.readFileSync(this.keyPath, 'utf8').trim();
      if (!/^[a-f0-9]{64}$/i.test(hex)) throw new Error('LEASE_KEY_INVALID');
      return Buffer.from(hex, 'hex');
    }
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyPath, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    return key;
  }

  _file(id) {
    if (!ID_RE.test(String(id || ''))) throw new Error('INVALID_LEASE_ID');
    return path.join(this.dir, `${id}.json`);
  }

  create({
    projectId,
    workspaceRealPath,
    branch,
    head = null,
    baselineHead = head,
    agentId,
    role,
    paths,
    operations = ['apply_patch'],
    minutes = DEFAULT_MINUTES,
    maxFiles = 20,
    maxDiffBytes = 262144,
    maxApplies = 50,
    createdBy = null
  }) {
    if (!projectId || !workspaceRealPath || !agentId || !role) throw new Error('LEASE_FIELDS_REQUIRED');
    if (!Array.isArray(paths) || paths.length === 0) throw new Error('LEASE_SCOPE_REQUIRED');
    const resolvedHead = baselineHead || head || null;
    const leaseMinutes = Math.max(1, Math.min(Number(minutes) || DEFAULT_MINUTES, MAX_MINUTES));
    const scope = [...new Set(paths.map(assertRelativeScope))];
    const ops = [...new Set(operations)];
    if (ops.length === 0 || ops.some((op) => op !== 'apply_patch')) throw new Error('LEASE_OPERATION_NOT_ALLOWED');
    const now = Date.now();
    const record = {
      leaseId: crypto.randomUUID(),
      projectId: String(projectId),
      workspaceRealPath: String(workspaceRealPath),
      repoIdentity: `${String(workspaceRealPath).toLowerCase()}|${branch || ''}|${resolvedHead || ''}`,
      branch: branch || null,
      baselineHead: resolvedHead,
      agentId: String(agentId),
      role: String(role),
      paths: scope,
      operations: ops,
      maxFiles: Math.max(1, Math.min(Number(maxFiles) || 20, 200)),
      maxDiffBytes: Math.max(1, Math.min(Number(maxDiffBytes) || 262144, 8 * 1024 * 1024)),
      maxApplies: Math.max(1, Math.min(Number(maxApplies) || 50, 500)),
      uses: 0,
      policyVersion: this.policyVersion,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + leaseMinutes * 60 * 1000).toISOString(),
      expiresAtMs: now + leaseMinutes * 60 * 1000,
      revokedAt: null,
      createdBy
    };
    record.hmac = sign(this._key(), record);
    atomicWrite(this._file(record.leaseId), record);
    return record;
  }

  get(id) {
    try {
      return JSON.parse(fs.readFileSync(this._file(id), 'utf8'));
    } catch {
      return null;
    }
  }

  list() {
    try {
      return fs.readdirSync(this.dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    } catch {
      return [];
    }
  }

  _write(record) {
    record.hmac = sign(this._key(), record);
    atomicWrite(this._file(record.leaseId), record);
    return record;
  }

  _reclaimLeaseLock(lock) {
    const guard = `${lock}.reclaim`;
    try {
      const fd = fs.openSync(guard, 'wx', 0o600);
      fs.closeSync(fd);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const guardStat = fs.statSync(guard);
        if (Date.now() - guardStat.mtimeMs > 10000) {
          const stale = `${guard}.stale-${process.pid}-${crypto.randomUUID()}`;
          fs.renameSync(guard, stale);
          fs.rmSync(stale, { force: true });
        }
      } catch { /* another reclaimer is active */ }
      return;
    }
    try {
      const stat = fs.statSync(lock);
      if (Date.now() - stat.mtimeMs > 10000) {
        const stale = `${lock}.stale-${process.pid}-${crypto.randomUUID()}`;
        fs.renameSync(lock, stale);
        fs.rmSync(stale, { force: true });
      }
    } catch { /* lock disappeared or is fresh */ }
    finally {
      try { fs.rmSync(guard, { force: true }); } catch { /* noop */ }
    }
  }

  _withLeaseLock(id, fn) {
    const file = this._file(id);
    const lock = `${file}.lock`;
    const token = `${process.pid}-${crypto.randomUUID()}`;
    let acquired = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        const fd = fs.openSync(lock, 'wx', 0o600);
        fs.writeFileSync(fd, token, 'utf8');
        fs.closeSync(fd);
        acquired = true;
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        this._reclaimLeaseLock(lock);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (!acquired) throw new Error('LEASE_LOCK_BUSY');
    try {
      return fn();
    } finally {
      try {
        const current = fs.readFileSync(lock, 'utf8').trim();
        if (current === token) fs.rmSync(lock, { force: true });
      } catch { /* lock already gone or replaced */ }
    }
  }

  revoke(id) {
    return this._withLeaseLock(id, () => {
      const record = this.get(id);
      if (!record) return { ok: false, reason: 'LEASE_NOT_FOUND' };
      if (record.revokedAt) return { ok: true, record };
      record.revokedAt = new Date().toISOString();
      return { ok: true, record: this._write(record) };
    });
  }

  revokeAll() {
    const revoked = [];
    for (const record of this.list()) {
      if (!record.revokedAt) revoked.push(this.revoke(record.leaseId).record);
    }
    return revoked;
  }

  // Reserve one apply slot before writing. Reserving before the write is
  // conservative: a failed write still consumes a slot, so the cap cannot be
  // exceeded by retries.
  recordUse(id, { now = Date.now(), policyVersion = this.policyVersion } = {}) {
    return this._withLeaseLock(id, () => {
      const record = this.get(id);
      if (!record) return { ok: false, reason: 'LEASE_NOT_FOUND' };
      if (record.revokedAt) return { ok: false, reason: 'LEASE_REVOKED' };
      if (!Number.isFinite(record.expiresAtMs) || now > record.expiresAtMs) {
        return { ok: false, reason: 'LEASE_EXPIRED' };
      }
      if (record.policyVersion !== policyVersion) {
        return { ok: false, reason: 'LEASE_POLICY_VERSION_MISMATCH' };
      }
      if (!sameHex(record.hmac, sign(this._key(), record))) {
        return { ok: false, reason: 'LEASE_INTEGRITY_FAILED' };
      }
      if (Number(record.uses || 0) >= Number(record.maxApplies || 50)) {
        return { ok: false, reason: 'LEASE_APPLY_LIMIT' };
      }
      record.uses = Number(record.uses || 0) + 1;
      return { ok: true, lease: this._write(record) };
    });
  }

  verify(id, { policyVersion = this.policyVersion, now = Date.now() } = {}) {
    const record = this.get(id);
    if (!record) return { ok: false, reason: 'LEASE_NOT_FOUND' };
    if (record.revokedAt) return { ok: false, reason: 'LEASE_REVOKED' };
    if (!Number.isFinite(record.expiresAtMs) || now > record.expiresAtMs) {
      return { ok: false, reason: 'LEASE_EXPIRED' };
    }
    if (record.policyVersion !== policyVersion) {
      return { ok: false, reason: 'LEASE_POLICY_VERSION_MISMATCH' };
    }
    if (!sameHex(record.hmac, sign(this._key(), record))) {
      return { ok: false, reason: 'LEASE_INTEGRITY_FAILED' };
    }
    return { ok: true, lease: record };
  }
}

export { MAX_MINUTES, DEFAULT_MINUTES };
