// File-group writer locks. One writer per overlapping scope, per project.
// Locks are persisted so a crashed process cannot leave a permanently held lock:
// a lock whose owner PID is gone (or is older than MAX_AGE_MS) is reclaimed.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function safeId(value, label) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(String(value || ''))) {
    throw new Error(`INVALID_${label}`);
  }
  return String(value);
}

function normalizeScope(scope) {
  if (!Array.isArray(scope) || scope.length === 0) throw new Error('SCOPE_REQUIRED');
  return [...new Set(scope.map((entry) => {
    const normalized = String(entry || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
    if (!normalized || normalized.includes('..') || normalized.startsWith('/')) {
      throw new Error('SCOPE_INVALID');
    }
    return normalized;
  }))];
}

function overlaps(a, b) {
  return a.some((left) => b.some((right) => left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class LockManager {
  constructor(stateDir) {
    this.root = path.join(stateDir, 'locks');
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  _dir(projectId) {
    const dir = path.join(this.root, safeId(projectId, 'PROJECT_ID'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  _withMutex(projectId, fn) {
    const dir = this._dir(projectId);
    const mutex = path.join(dir, '.mutex');
    let acquired = false;
    for (let i = 0; i < 200; i += 1) {
      try {
        fs.mkdirSync(mutex);
        acquired = true;
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        sleep(10);
      }
    }
    if (!acquired) throw new Error('LOCK_MUTEX_BUSY');
    try {
      return fn(dir);
    } finally {
      try { fs.rmdirSync(mutex); } catch { /* already gone */ }
    }
  }

  list(projectId) {
    const dir = this._dir(projectId);
    const locks = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        locks.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
      } catch {
        // Ignore a torn lock file; it is not a valid grant.
      }
    }
    return locks;
  }

  _reapStale(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      let lock;
      try {
        lock = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        try { fs.unlinkSync(file); } catch { /* noop */ }
        continue;
      }
      const age = Date.now() - new Date(lock.createdAt || 0).getTime();
      if (age > MAX_AGE_MS || !pidAlive(lock.pid)) {
        try { fs.unlinkSync(file); } catch { /* noop */ }
      }
    }
  }

  acquire({ projectId, jobId, agentId, scope, pid }) {
    safeId(jobId, 'JOB_ID');
    const normalized = normalizeScope(scope);
    return this._withMutex(projectId, (dir) => {
      this._reapStale(dir);
      const existing = this.list(projectId);
      for (const lock of existing) {
        if (overlaps(normalized, lock.scope || [])) {
          return { ok: false, conflict: lock };
        }
      }
      const record = {
        lockId: randomUUID(),
        projectId,
        jobId,
        agentId,
        scope: normalized,
        pid,
        createdAt: new Date().toISOString()
      };
      fs.writeFileSync(path.join(dir, `${jobId}.json`), JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
      return { ok: true, record };
    });
  }

  release(projectId, jobId) {
    return this._withMutex(projectId, (dir) => {
      const file = path.join(dir, `${jobId}.json`);
      try {
        fs.unlinkSync(file);
        return true;
      } catch {
        return false;
      }
    });
  }

  updatePid(projectId, jobId, pid) {
    return this._withMutex(projectId, (dir) => {
      const file = path.join(dir, `${jobId}.json`);
      try {
        const record = JSON.parse(fs.readFileSync(file, 'utf8'));
        record.pid = pid;
        fs.writeFileSync(file, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    });
  }
}
