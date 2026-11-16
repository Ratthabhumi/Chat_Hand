// Single-use, time-bounded, out-of-band approval gate.
//
// The MCP caller (ChatGPT) can REQUEST a write/test operation, but it can never
// APPROVE one. Approval happens only through gateway/approve.mjs, executed
// locally by a human on the machine, which writes an approval decision next to
// the request. Consumption is atomic: a lock file is created with 'wx' so a
// second attempt to use the same approval fails even under races.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { hashPayload } from './audit.mjs';

export class ApprovalGate {
  constructor(stateDir, { ttlSeconds = 300 } = {}) {
    this.dir = path.join(stateDir, 'approvals');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.ttlSeconds = ttlSeconds;
  }

  _file(id) {
    if (!/^[a-f0-9-]{36}$/.test(String(id || ''))) throw new Error('INVALID_APPROVAL_ID');
    return path.join(this.dir, `${id}.json`);
  }

  _lockFile(id) {
    return path.join(this.dir, `${id}.lock`);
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

  request({ tool, args, operation, target, summary, preview }) {
    const payloadHash = hashPayload({ tool, args });
    const now = Date.now();
    const record = {
      id: randomUUID(),
      status: 'pending',
      tool,
      operation,
      target,
      summary,
      preview: typeof preview === 'string' ? preview.slice(0, 24000) : null,
      payloadHash,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.ttlSeconds * 1000).toISOString(),
      expiresAtMs: now + this.ttlSeconds * 1000,
      requestedBy: 'mcp-caller',
      decidedAt: null,
      decidedBy: null,
      consumedAt: null
    };
    this._write(record);
    return record;
  }

  decide(id, decision, note = '') {
    const record = this.read(id);
    if (!record) return { ok: false, reason: 'APPROVAL_NOT_FOUND' };
    if (record.status !== 'pending') return { ok: false, reason: `APPROVAL_ALREADY_${record.status.toUpperCase()}` };
    if (Date.now() > record.expiresAtMs) {
      record.status = 'expired';
      this._write(record);
      return { ok: false, reason: 'APPROVAL_EXPIRED' };
    }
    if (decision !== 'approved' && decision !== 'denied') return { ok: false, reason: 'INVALID_DECISION' };
    record.status = decision;
    record.decidedAt = new Date().toISOString();
    record.decidedBy = `${os.hostname()}\\${os.userInfo().username}`;
    record.note = String(note || '').slice(0, 500);
    this._write(record);
    return { ok: true, record };
  }

  /**
   * Consume an approval exactly once for the exact operation payload.
   * @returns {{ok:true, record:object} | {ok:false, reason:string}}
   */
  consume(id, payloadHash) {
    const record = this.read(id);
    if (!record) return { ok: false, reason: 'APPROVAL_NOT_FOUND' };
    if (Date.now() > record.expiresAtMs) {
      record.status = 'expired';
      this._write(record);
      return { ok: false, reason: 'APPROVAL_EXPIRED' };
    }
    if (record.status !== 'approved') return { ok: false, reason: `APPROVAL_NOT_APPROVED:${record.status}` };
    if (record.payloadHash !== payloadHash) return { ok: false, reason: 'APPROVAL_PAYLOAD_MISMATCH' };

    try {
      fs.closeSync(fs.openSync(this._lockFile(id), 'wx', 0o600));
    } catch {
      return { ok: false, reason: 'APPROVAL_ALREADY_CONSUMED' };
    }

    record.status = 'consumed';
    record.consumedAt = new Date().toISOString();
    this._write(record);
    return { ok: true, record };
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
