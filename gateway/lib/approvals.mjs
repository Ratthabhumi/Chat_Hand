// Single-use, time-bounded, out-of-band approval gate.
//
// The MCP caller (ChatGPT) can REQUEST a write/test operation, but it can never
// APPROVE one. Approval happens only through gateway/approve.mjs, executed
// locally by a human on the machine, which writes an approval decision next to
// the request. Consumption is atomic: a transition lock serializes decisions,
// revocations and consumption, and a `.lock` marker makes single-use durable.
//
// State machine:
//   pending --approve--> approved --consume--> consumed
//   pending --deny-----> denied
//   pending/approved --revoke--> revoked
//   pending/approved --expiry--> expired
// Terminal states (consumed, denied, revoked, expired) are immutable. A later
// consume/decide/revoke must never reclassify them.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { hashPayload } from './audit.mjs';

// A bounded ceiling. The policy may choose a shorter TTL, but never an
// unbounded one. Sub-second values remain available for deterministic tests.
export const MAX_APPROVAL_TTL_SECONDS = 3600;

function normalizeNow(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.floor(number) : Date.now();
}

export class ApprovalGate {
  constructor(stateDir, { ttlSeconds = 300 } = {}) {
    this.dir = path.join(stateDir, 'approvals');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const requested = Number(ttlSeconds);
    this.ttlSeconds = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.max(requested, 0.001), MAX_APPROVAL_TTL_SECONDS)
      : 300;
  }

  _file(id) {
    if (!/^[a-f0-9-]{36}$/.test(String(id || ''))) throw new Error('INVALID_APPROVAL_ID');
    return path.join(this.dir, `${id}.json`);
  }

  _lockFile(id) {
    return path.join(this.dir, `${id}.lock`);
  }

  _transitionLockFile(id) {
    this._file(id); // validate the id before building any path
    return path.join(this.dir, `${id}.transition.lock`);
  }

  read(id) {
    try {
      return JSON.parse(fs.readFileSync(this._file(id), 'utf8'));
    } catch {
      return null;
    }
  }

  _write(record) {
    const target = this._file(record.id);
    // Unique temp name: a decide and a consume can overlap on the same approval.
    const temp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    fs.writeFileSync(temp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, target);
  }

  _withTransitionLock(id, fn) {
    const lock = this._transitionLockFile(id);
    let acquired = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        const fd = fs.openSync(lock, 'wx', 0o600);
        fs.closeSync(fd);
        acquired = true;
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const stat = fs.statSync(lock);
          if (Date.now() - stat.mtimeMs > 10000) {
            const stale = `${lock}.stale-${process.pid}-${randomUUID()}`;
            fs.renameSync(lock, stale);
            fs.rmSync(stale, { force: true });
          }
        } catch { /* another waiter claimed it */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (!acquired) throw new Error('APPROVAL_LOCK_BUSY');
    try {
      return fn();
    } finally {
      try { fs.rmSync(lock, { force: true }); } catch { /* noop */ }
    }
  }

  request({ tool, args, operation, target, summary, preview, context = null }, { now = Date.now() } = {}) {
    const payloadHash = hashPayload({ tool, args });
    const createdAt = normalizeNow(now);
    const ttlMs = Math.max(1, Math.round(this.ttlSeconds * 1000));
    const record = {
      id: randomUUID(),
      status: 'pending',
      tool,
      operation,
      target,
      summary,
      preview: typeof preview === 'string' ? preview.slice(0, 24000) : null,
      context: context && typeof context === 'object' ? context : null,
      payloadHash,
      ttlSeconds: this.ttlSeconds,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + ttlMs).toISOString(),
      expiresAtMs: createdAt + ttlMs,
      requestedBy: 'mcp-caller',
      decidedAt: null,
      decidedBy: null,
      consumedAt: null,
      expiredAt: null,
      revokedAt: null
    };
    this._write(record);
    return record;
  }

  decide(id, decision, note = '', { now = Date.now() } = {}) {
    return this._withTransitionLock(id, () => {
      const record = this.read(id);
      if (!record) return { ok: false, reason: 'APPROVAL_NOT_FOUND' };
      // Terminal states are immutable. Never let a late decision overwrite a
      // consumed/expired/revoked/denied approval.
      if (record.status !== 'pending') {
        return { ok: false, reason: `APPROVAL_ALREADY_${String(record.status).toUpperCase()}` };
      }
      const at = normalizeNow(now);
      if (at > record.expiresAtMs) {
        record.status = 'expired';
        record.expiredAt = new Date(at).toISOString();
        this._write(record);
        return { ok: false, reason: 'APPROVAL_EXPIRED' };
      }
      if (decision !== 'approved' && decision !== 'denied') {
        return { ok: false, reason: 'INVALID_DECISION' };
      }
      record.status = decision;
      record.decidedAt = new Date(at).toISOString();
      record.decidedBy = `${os.hostname()}\\${os.userInfo().username}`;
      record.note = String(note || '').slice(0, 500);
      this._write(record);
      return { ok: true, record };
    });
  }

  revoke(id, { now = Date.now(), note = '' } = {}) {
    return this._withTransitionLock(id, () => {
      const record = this.read(id);
      if (!record) return { ok: false, reason: 'APPROVAL_NOT_FOUND' };
      if (['consumed', 'denied', 'revoked', 'expired'].includes(record.status)) {
        return { ok: false, reason: `APPROVAL_ALREADY_${String(record.status).toUpperCase()}` };
      }
      const at = normalizeNow(now);
      if (at > record.expiresAtMs) {
        record.status = 'expired';
        record.expiredAt = new Date(at).toISOString();
        this._write(record);
        return { ok: false, reason: 'APPROVAL_EXPIRED' };
      }
      record.status = 'revoked';
      record.revokedAt = new Date(at).toISOString();
      record.note = String(note || '').slice(0, 500);
      this._write(record);
      return { ok: true, record };
    });
  }

  /**
   * Validate an approval without consuming it. Used to reject an invalid,
   * expired or replayed approval before expensive pre-job work. `consume` remains
   * the authoritative single-use check.
   */
  validate(id, payloadHash, { target = null, now = Date.now() } = {}) {
    const record = this.read(id);
    if (!record) return { ok: false, reason: 'APPROVAL_NOT_FOUND' };
    if (record.payloadHash !== payloadHash) return { ok: false, reason: 'APPROVAL_PAYLOAD_MISMATCH' };
    if (target !== null && record.target !== target) return { ok: false, reason: 'APPROVAL_TARGET_MISMATCH' };
    if (record.status === 'consumed') return { ok: false, reason: 'APPROVAL_ALREADY_CONSUMED' };
    if (record.status === 'revoked') return { ok: false, reason: 'APPROVAL_REVOKED' };
    if (record.status === 'expired') return { ok: false, reason: 'APPROVAL_EXPIRED' };
    if (record.status === 'denied') return { ok: false, reason: 'APPROVAL_DENIED' };
    if (record.status === 'pending') {
      if (normalizeNow(now) > record.expiresAtMs) return { ok: false, reason: 'APPROVAL_EXPIRED' };
      return { ok: false, reason: 'APPROVAL_PENDING' };
    }
    if (record.status !== 'approved') return { ok: false, reason: `APPROVAL_NOT_APPROVED:${record.status}` };
    if (normalizeNow(now) > record.expiresAtMs) return { ok: false, reason: 'APPROVAL_EXPIRED' };
    return { ok: true, record };
  }

  /**
   * Consume an approval exactly once for the exact operation payload and target.
   * Terminal states are never reclassified.
   * @returns {{ok:true, record:object} | {ok:false, reason:string}}
   */
  consume(id, payloadHash, { target = null, now = Date.now() } = {}) {
    return this._withTransitionLock(id, () => {
      const record = this.read(id);
      if (!record) return { ok: false, reason: 'APPROVAL_NOT_FOUND' };
      // Exact request binding is checked before any state mutation.
      if (record.payloadHash !== payloadHash) {
        return { ok: false, reason: 'APPROVAL_PAYLOAD_MISMATCH' };
      }
      if (target !== null && record.target !== target) {
        return { ok: false, reason: 'APPROVAL_TARGET_MISMATCH' };
      }

      if (record.status === 'consumed') return { ok: false, reason: 'APPROVAL_ALREADY_CONSUMED' };
      if (record.status === 'revoked') return { ok: false, reason: 'APPROVAL_REVOKED' };
      if (record.status === 'expired') return { ok: false, reason: 'APPROVAL_EXPIRED' };
      if (record.status === 'denied') return { ok: false, reason: 'APPROVAL_DENIED' };
      if (record.status === 'pending') {
        const at = normalizeNow(now);
        if (at > record.expiresAtMs) {
          record.status = 'expired';
          record.expiredAt = new Date(at).toISOString();
          this._write(record);
          return { ok: false, reason: 'APPROVAL_EXPIRED' };
        }
        return { ok: false, reason: 'APPROVAL_PENDING' };
      }
      if (record.status !== 'approved') {
        return { ok: false, reason: `APPROVAL_NOT_APPROVED:${record.status}` };
      }

      const at = normalizeNow(now);
      if (at > record.expiresAtMs) {
        // An approved-but-never-consumed approval is genuinely expired.
        record.status = 'expired';
        record.expiredAt = new Date(at).toISOString();
        this._write(record);
        return { ok: false, reason: 'APPROVAL_EXPIRED' };
      }

      try {
        fs.closeSync(fs.openSync(this._lockFile(id), 'wx', 0o600));
      } catch {
        // The durable single-use marker already exists.
        return { ok: false, reason: 'APPROVAL_ALREADY_CONSUMED' };
      }

      record.status = 'consumed';
      record.consumedAt = new Date(at).toISOString();
      this._write(record);
      return { ok: true, record };
    });
  }

  listPending() {
    try {
      return fs.readdirSync(this.dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          try {
            return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }
}
