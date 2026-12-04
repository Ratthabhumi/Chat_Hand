// Append-only, secret-redacting audit log for the MCP control plane.
// One JSON object per line. Never stores credential values.

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const SECRET_KEY = /(api[_ -]?key|token|secret|password|passwd|authorization|cookie|private[_ -]?key|dpapi)/i;
const SECRET_VALUE = /\b(sk-[A-Za-z0-9_-]{8,}|tunnel_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/g;

export function redact(value, depth = 0) {
  if (depth > 6) return '[DEPTH_LIMIT]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '[REDACTED]');
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? '[REDACTED]' : redact(item, depth + 1);
    }
    return out;
  }
  return '[UNSERIALIZABLE]';
}

export function hashPayload(payload) {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function readLastHash(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return null;
    const last = text.slice(text.lastIndexOf('\n') + 1);
    const record = JSON.parse(last);
    return typeof record.recordHash === 'string' ? record.recordHash : null;
  } catch {
    return null;
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function hasChainedRecords(dir) {
  for (const file of auditFilesInChainOrder(dir)) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (!text) continue;
      const last = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
      if (typeof last.recordHash === 'string') return true;
    } catch { /* torn record: treat as chained below */ }
  }
  return false;
}

// Deterministic chain order: creation time first, name as a tiebreaker. This
// keeps a fallback file (created later) after the primary even though
// "fallback-" sorts before ".jsonl" by name.
export function auditFilesInChainOrder(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => {
        const full = path.join(dir, name);
        let stat = null;
        try { stat = fs.statSync(full); } catch { /* noop */ }
        return { name, full, birthtimeMs: stat ? stat.birthtimeMs : 0 };
      })
      .sort((a, b) => (a.birthtimeMs - b.birthtimeMs) || a.name.localeCompare(b.name))
      .map((entry) => entry.full);
  } catch {
    return [];
  }
}

// Verify a chain file. For day rollover/fallback files, pass the previous file's
// last recordHash as initialPrev.
export function verifyChainFile(file, initialPrev = null) {
  let prev = initialPrev;
  let count = 0;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch {
    return { ok: false, reason: 'AUDIT_FILE_UNREADABLE', count, lastHash: prev };
  }
  if (!text) return { ok: true, count, lastHash: prev };
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    let record;
    try {
      record = JSON.parse(lines[index]);
    } catch {
      return { ok: false, reason: 'AUDIT_RECORD_UNREADABLE', index, count, lastHash: prev };
    }
    if (record.prevHash !== prev) {
      return { ok: false, reason: 'AUDIT_CHAIN_MISMATCH', index, count, lastHash: prev };
    }
    const { prevHash, recordHash, ...base } = record;
    const expected = createHash('sha256')
      .update(`${prev || ''}|${stableStringify(base)}`)
      .digest('hex');
    if (recordHash !== expected) {
      return { ok: false, reason: 'AUDIT_HASH_MISMATCH', index, count, lastHash: prev };
    }
    prev = recordHash;
    count += 1;
  }
  return { ok: true, count, lastHash: prev };
}

export class AuditLog {
  constructor(stateDir) {
    this.dir = path.join(stateDir, 'audit');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.file = this._dayFile();
    this.fallbackPinned = false;
    this.count = 0;
  }

  _dayFile() {
    return path.join(this.dir, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
  }

  _reclaimStaleLock(lock) {
    const guard = `${lock}.reclaim`;
    try {
      const fd = fs.openSync(guard, 'wx', 0o600);
      fs.closeSync(fd);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const guardStat = fs.statSync(guard);
        if (Date.now() - guardStat.mtimeMs > 10000) {
          const stale = `${guard}.stale-${process.pid}-${randomUUID()}`;
          fs.renameSync(guard, stale);
          fs.rmSync(stale, { force: true });
        }
      } catch { /* another reclaimer is active */ }
      return;
    }
    try {
      const stat = fs.statSync(lock);
      if (Date.now() - stat.mtimeMs > 10000) {
        // Under the reclaim guard, re-check and remove. Never restore a lock
        // that may have been refreshed: that is how two holders appear.
        const stale = `${lock}.stale-${process.pid}-${randomUUID()}`;
        fs.renameSync(lock, stale);
        fs.rmSync(stale, { force: true });
      }
    } catch { /* lock disappeared or is fresh */ }
    finally {
      try { fs.rmSync(guard, { force: true }); } catch { /* noop */ }
    }
  }

  _withLock(fn) {
    // One lock for the whole directory, so approve.mjs and the gateway cannot
    // fork the chain by locking different day/fallback files.
    const lock = path.join(this.dir, 'audit.chain.lock');
    const token = `${process.pid}-${randomUUID()}`;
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
        this._reclaimStaleLock(lock);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (!acquired) throw new Error('AUDIT_LOCK_BUSY');
    try {
      return fn();
    } finally {
      try {
        const current = fs.readFileSync(lock, 'utf8').trim();
        if (current === token) fs.rmSync(lock, { force: true });
      } catch { /* lock already gone or replaced */ }
    }
  }

  _validatedHead() {
    const headPath = path.join(this.dir, 'chain.head');
    let raw;
    try {
      raw = fs.readFileSync(headPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        // A missing head is only a fresh start when there is no chained record.
        if (hasChainedRecords(this.dir)) throw new Error('AUDIT_CHAIN_HEAD_INVALID');
        return null;
      }
      throw error;
    }
    let head;
    try {
      head = JSON.parse(raw);
    } catch {
      throw new Error('AUDIT_CHAIN_HEAD_INVALID');
    }
    if (!head.hash || !head.file) throw new Error('AUDIT_CHAIN_HEAD_INVALID');
    const file = path.join(this.dir, head.file);
    if (!fs.existsSync(file)) throw new Error('AUDIT_CHAIN_HEAD_INVALID');
    const last = readLastHash(file);
    if (last !== head.hash) {
      const healed = this._healHead(head, file);
      if (!healed) throw new Error('AUDIT_CHAIN_HEAD_INVALID');
      return healed;
    }
    // A crash at a day rollover or fallback can leave the next record in a
    // different file while chain.head still names the previous one. Heal only
    // when that file's last record chains from the recorded head and verifies.
    for (const other of auditFilesInChainOrder(this.dir)) {
      if (other === file) continue;
      const healed = this._healHead(head, other);
      if (healed) return healed;
    }
    return head;
  }

  _writeHead(hash, file = this.file) {
    const head = path.join(this.dir, 'chain.head');
    const temp = `${head}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    fs.writeFileSync(temp, JSON.stringify({
      file: path.basename(file),
      hash,
      updatedAt: new Date().toISOString()
    }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, head);
  }

  _healHead(head, file) {
    // A crash after append but before the head write leaves a one-record lag.
    // Accept it only when the last record is well formed and chains from the
    // recorded head, then advance chain.head.
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (!text) return null;
      const last = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
      if (last.prevHash !== head.hash) return null;
      const { prevHash, recordHash, ...base } = last;
      const expected = createHash('sha256')
        .update(`${prevHash || ''}|${stableStringify(base)}`)
        .digest('hex');
      if (expected !== recordHash) return null;
      this._writeHead(recordHash, file);
      return { file: path.basename(file), hash: recordHash };
    } catch {
      return null;
    }
  }

  record(entry) {
    const record = this._withLock(() => {
      const head = this._validatedHead();
      // Recompute the day file inside the lock. A gateway running past UTC
      // midnight must move to today's file instead of growing yesterday's.
      // After a failover, resume the fallback named by chain.head so a restart
      // cannot append the next record before it.
      if (!this.fallbackPinned) {
        const day = this._dayFile();
        const stem = path.basename(day, '.jsonl');
        this.file = (head && head.file.startsWith(`${stem}-fallback-`) && fs.existsSync(path.join(this.dir, head.file)))
          ? path.join(this.dir, head.file)
          : day;
      }
      const base = {
        ts: new Date().toISOString(),
        auditId: randomUUID(),
        ...redact(entry)
      };
      // Normalize away undefined values before hashing so the hash is computed
      // over exactly the JSON that is appended.
      const normalized = JSON.parse(JSON.stringify(base));
      // Tamper-evident chain. A same-user process can still rewrite the file,
      // but an edit that does not recompute every subsequent record is
      // detectable with verifyChainFile().
      const prevHash = this._lastHash();
      const recordHash = createHash('sha256')
        .update(`${prevHash || ''}|${stableStringify(normalized)}`)
        .digest('hex');
      const wrapped = { ...normalized, prevHash, recordHash };
      const line = `${JSON.stringify(wrapped)}\n`;
      try {
        fs.appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600 });
      } catch (error) {
        // A damaged or locked primary audit file must not take the whole
        // control plane down. Fail over to a sibling file; if that also fails,
        // the caller gets an error (fail closed) instead of running unaudited.
        const fallback = this.file.replace(/\.jsonl$/, `-fallback-${Date.now()}.jsonl`);
        fs.appendFileSync(fallback, line, { encoding: 'utf8', mode: 0o600 });
        this.file = fallback;
        this.fallbackPinned = true;
      }
      this._writeHead(recordHash);
      return wrapped;
    });
    this.count += 1;
    return record;
  }

  _lastHash() {
    // chain.head is authoritative and validated by _validatedHead().
    const head = this._validatedHead();
    if (head) return head.hash;
    const files = auditFilesInChainOrder(this.dir);
    for (let index = files.length - 1; index >= 0; index -= 1) {
      const hash = readLastHash(files[index]);
      if (hash) return hash;
    }
    return null;
  }

  tail(limit = 20) {
    try {
      const lines = fs.readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  allAuditFiles() {
    try {
      return fs.readdirSync(this.dir).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(this.dir, name));
    } catch {
      return [];
    }
  }
}
