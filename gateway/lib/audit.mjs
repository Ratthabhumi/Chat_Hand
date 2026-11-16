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

export class AuditLog {
  constructor(stateDir) {
    this.dir = path.join(stateDir, 'audit');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.file = path.join(this.dir, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
    this.count = 0;
  }

  record(entry) {
    const record = {
      ts: new Date().toISOString(),
      auditId: randomUUID(),
      ...redact(entry)
    };
    const line = `${JSON.stringify(record)}\n`;
    try {
      fs.appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      // A damaged or locked primary audit file must not take the whole control
      // plane down. Fail over to a sibling file; if that also fails, the caller
      // gets an error (fail closed) instead of silently running unaudited.
      const fallback = this.file.replace(/\.jsonl$/, `-fallback-${Date.now()}.jsonl`);
      fs.appendFileSync(fallback, line, { encoding: 'utf8', mode: 0o600 });
      this.file = fallback;
    }
    this.count += 1;
    return record;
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
