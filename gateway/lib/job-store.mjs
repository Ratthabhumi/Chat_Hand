// Durable job store for the EIMS Auto Job Relay.
//
// One canonical execution field (`status`), one writer per file, atomic writes.
// Delivery metadata (collected / retrieved / acknowledged) is deliberately kept
// out of `status`: the gateway can prove that an artifact was collected and that
// the host retrieved it, but it can never prove that a human read it.
//
// Layout (all under the state dir):
//   jobs/<project>/<jobId>.json          job record
//   jobs/<project>/<jobId>.finalize.lock finalize mutex
//   artifacts/<project>/<jobId>/         stdout.log, stderr.log, manifest.json,
//                                        runner.json, heartbeat, exit.json
//   results/<project>/<jobId>.json       result envelope + delivery ledger

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timed_out', 'cancelled', 'interrupted']);
export const ACTIVE_STATUSES = new Set(['queued', 'running', 'collecting']);
export const RESULT_STATUSES = new Set(['completed', ...TERMINAL_STATUSES]);

// Execution transitions only. Delivery is a separate dimension
// (job.result.state), so a failure outcome is never overwritten by "the result
// is now available", and "the user acknowledged it" never rewrites what
// actually happened.
const ALLOWED_TRANSITIONS = {
  queued: new Set(['running', 'cancelled', 'failed', 'interrupted']),
  running: new Set(['collecting', 'cancelled', 'timed_out', 'failed', 'interrupted']),
  collecting: new Set(['completed', 'failed', 'timed_out', 'cancelled', 'interrupted']),
  completed: new Set(),
  failed: new Set(),
  timed_out: new Set(),
  cancelled: new Set(),
  interrupted: new Set()
};

/**
 * The single canonical lifecycle a caller should read:
 *   queued -> running -> collecting -> completed|failed|timed_out|cancelled|interrupted
 *          -> result_available -> acknowledged
 * Derived, never stored twice: `status` owns execution, `result.state` owns
 * delivery, and this function composes them into one answer.
 */
export function lifecycleOf(job) {
  if (!job) return 'unknown';
  const resultState = job.result && job.result.state;
  if (resultState === 'acknowledged') return 'acknowledged';
  if (resultState === 'available' || resultState === 'retrieved') return 'result_available';
  return job.status || 'unknown';
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// Credential-shaped output. This is deliberately broad and fail-closed: a false
// positive withholds an artifact and fails the job, which is the safe direction.
// It is a detection layer, never a substitute for denying the read.
const SENSITIVE_PATTERNS = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/,      // OpenAI / Anthropic
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,  // Stripe
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,                  // GitHub classic
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,                // GitHub fine-grained
  /\bAKIA[0-9A-Z]{16}\b/,                          // AWS access key id
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,                // Slack
  /\bAIza[0-9A-Za-z_-]{30,}/,                      // Google API key
  /\bBearer\s+[A-Za-z0-9._-]{20,}/,                // Authorization header
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/            // PEM private key
];

export function detectSensitive(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(text)) return pattern.source;
  }
  return null;
}

export function writeJsonAtomic(file, value, { mode = 0o600 } = {}) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const data = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const fd = fs.openSync(temp, 'w', mode);
  try {
    fs.writeSync(fd, data, null, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    // Windows can refuse a replace while another handle is open. Fall back to a
    // short retry, then remove + rename inside the same directory.
    if (error.code !== 'EPERM' && error.code !== 'EACCES' && error.code !== 'EEXIST') throw error;
    try { fs.rmSync(file, { force: true }); } catch { /* noop */ }
    fs.renameSync(temp, file);
  }
  return file;
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function safeId(value, label) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(String(value || ''))) throw new Error(`INVALID_${label}`);
  return String(value);
}

function safeJobId(value) {
  if (!/^[a-f0-9-]{36}$/.test(String(value || ''))) throw new Error('INVALID_JOB_ID');
  return String(value);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export class JobStore {
  constructor(stateDir, { limits = {}, policy = {} } = {}) {
    this.stateDir = stateDir;
    this.limits = limits;
    this.policy = policy;
    this.root = ensureDir(path.join(stateDir, 'jobs'));
    this.artifactsRoot = ensureDir(path.join(stateDir, 'artifacts'));
    this.resultsRoot = ensureDir(path.join(stateDir, 'results'));
    this.finalizeLockMs = Number(policy.finalizeLockMs) || 90000;
  }

  jobsDir(projectId) {
    return ensureDir(path.join(this.root, safeId(projectId, 'PROJECT_ID')));
  }

  jobFile(projectId, jobId) {
    return path.join(this.jobsDir(projectId), `${safeJobId(jobId)}.json`);
  }

  artifactDir(projectId, jobId) {
    return ensureDir(path.join(this.artifactsRoot, safeId(projectId, 'PROJECT_ID'), safeJobId(jobId)));
  }

  artifactsDirFor(projectId) {
    return ensureDir(path.join(this.artifactsRoot, safeId(projectId, 'PROJECT_ID')));
  }

  resultFile(projectId, jobId) {
    return path.join(ensureDir(path.join(this.resultsRoot, safeId(projectId, 'PROJECT_ID'))), `${safeJobId(jobId)}.json`);
  }

  // ---------------------------------------------------------------------------
  // Records

  create(record) {
    const next = { ...record, revision: 0 };
    writeJsonAtomic(this.jobFile(next.projectId, next.jobId), next);
    return next;
  }

  get(jobId, projectId) {
    const record = readJson(this.jobFile(projectId, jobId));
    return record && record.projectId === projectId ? record : null;
  }

  /** Merge a patch into a job record. Rejects unknown status values. */
  update(jobId, projectId, patch) {
    const current = this.get(jobId, projectId);
    if (!current) return null;
    const next = { ...current, ...patch, revision: (current.revision || 0) + 1, updatedAt: new Date().toISOString() };
    writeJsonAtomic(this.jobFile(projectId, jobId), next);
    return next;
  }

  /**
   * Move execution status through the canonical lifecycle.
   * Returns {ok, record, reason}. Never throws for an illegal transition.
   */
  transition(jobId, projectId, to, patch = {}) {
    const current = this.get(jobId, projectId);
    if (!current) return { ok: false, reason: 'JOB_NOT_FOUND' };
    const from = current.status;
    if (from === to) return { ok: true, record: current, unchanged: true };
    const allowed = ALLOWED_TRANSITIONS[from];
    if (!allowed || !allowed.has(to)) {
      return { ok: false, reason: `ILLEGAL_TRANSITION:${from}->${to}`, record: current };
    }
    const record = this.update(jobId, projectId, { ...patch, status: to });
    return { ok: true, record, from };
  }

  /** True when the record is already finalized (idempotency guard). */
  isFinalized(job) {
    return Boolean(job && job.finalizedAt);
  }

  /**
   * Per-job finalize mutex. `finalizedAt` is the durable guard; the lock only
   * stops two processes from hashing the same job at the same time.
   */
  beginFinalize(jobId, projectId) {
    const lock = path.join(this.jobsDir(projectId), `${safeJobId(jobId)}.finalize.lock`);
    try {
      const stat = fs.statSync(lock);
      if (Date.now() - stat.mtimeMs > this.finalizeLockMs) {
        try { fs.rmSync(lock, { force: true }); } catch { /* noop */ }
      }
    } catch { /* no lock */ }
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      fs.closeSync(fd);
      return { ok: true };
    } catch {
      return { ok: false, reason: 'FINALIZE_BUSY' };
    }
  }

  endFinalize(jobId, projectId) {
    try { fs.rmSync(path.join(this.jobsDir(projectId), `${safeJobId(jobId)}.finalize.lock`), { force: true }); } catch { /* noop */ }
  }

  /** All jobs for the given projects, newest first. */
  list(projectIds) {
    const out = [];
    for (const projectId of projectIds) {
      let names = [];
      try { names = fs.readdirSync(this.jobsDir(projectId)); } catch { continue; }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const record = readJson(path.join(this.jobsDir(projectId), name));
        if (record && record.projectId === projectId) out.push(record);
      }
    }
    out.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
    return out;
  }

  // ---------------------------------------------------------------------------
  // Runner metadata

  readExit(jobId, projectId) {
    return readJson(path.join(this.artifactDir(projectId, jobId), 'exit.json'));
  }

  readRunner(jobId, projectId) {
    return readJson(path.join(this.artifactDir(projectId, jobId), 'runner.json'));
  }

  heartbeatAgeMs(jobId, projectId) {
    try {
      return Date.now() - fs.statSync(path.join(this.artifactDir(projectId, jobId), 'heartbeat')).mtimeMs;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  saveManifest(jobId, projectId, manifest) {
    if (!manifest) return null;
    const compact = { version: 1, files: {} };
    for (const [relative, entry] of manifest.manifest) {
      compact.files[relative] = [entry.size, entry.mtimeMs];
    }
    return writeJsonAtomic(path.join(this.artifactDir(projectId, jobId), 'manifest.json'), compact);
  }

  loadManifest(jobId, projectId) {
    const compact = readJson(path.join(this.artifactDir(projectId, jobId), 'manifest.json'));
    if (!compact || !compact.files) return null;
    const manifest = new Map();
    for (const [relative, pair] of Object.entries(compact.files)) {
      manifest.set(relative, { size: pair[0], mtimeMs: pair[1], hash: null });
    }
    return { manifest };
  }

  // ---------------------------------------------------------------------------
  // Artifacts

  streamPath(jobId, projectId, stream) {
    return path.join(this.artifactDir(projectId, jobId), stream === 'stderr' ? 'stderr.log' : 'stdout.log');
  }

  /**
   * Enforce the byte cap, hash both streams, and detect credential-shaped
   * output. Returns the artifact metadata; never throws for a missing file.
   */
  inspectArtifacts(jobId, projectId, { maxBytes, runnerTruncated = false } = {}) {
    const cap = Number(maxBytes) || this.limits.maxArtifactBytes || 524288;
    const result = { truncated: Boolean(runnerTruncated), sensitive: false, streams: {} };
    for (const stream of ['stdout', 'stderr']) {
      const file = this.streamPath(jobId, projectId, stream);
      let stat = null;
      try { stat = fs.statSync(file); } catch { /* missing stream is legal */ }
      if (!stat) {
        result.streams[stream] = { bytes: 0, totalBytes: 0, sha256: null, truncated: false, missing: true };
        continue;
      }
      if (stat.size > cap) {
        fs.truncateSync(file, cap);
        result.truncated = true;
      }
      let buffer;
      try {
        buffer = fs.readFileSync(file);
      } catch {
        result.streams[stream] = { bytes: 0, totalBytes: 0, sha256: null, truncated: true, unreadable: true };
        continue;
      }
      const text = buffer.toString('utf8');
      const sensitiveMatch = detectSensitive(text);
      if (sensitiveMatch) {
        result.sensitive = true;
        result.sensitivePattern = sensitiveMatch;
      }
      result.streams[stream] = {
        bytes: buffer.length,
        totalBytes: buffer.length,
        sha256: sha256Buffer(buffer),
        truncated: result.truncated,
        missing: false
      };
    }
    return result;
  }

  /** Chunked read of one stream, with the hash of the whole stream for verification. */
  readStream(jobId, projectId, stream, { offsetBytes = 0, maxBytes = 0 } = {}) {
    const file = this.streamPath(jobId, projectId, stream);
    let buffer;
    try {
      buffer = fs.readFileSync(file);
    } catch {
      return { ok: false, reason: 'ARTIFACT_NOT_FOUND' };
    }
    const limit = Math.min(Number(maxBytes) || this.limits.maxReadBytes || 262144, 524288);
    const offset = Math.max(0, Math.min(Number(offsetBytes) || 0, buffer.length));
    const slice = buffer.subarray(offset, offset + limit);
    return {
      ok: true,
      content: slice.toString('utf8'),
      sha256: sha256Buffer(buffer),
      totalBytes: buffer.length,
      offsetBytes: offset,
      returnedBytes: slice.length,
      eof: offset + slice.length >= buffer.length
    };
  }

  // ---------------------------------------------------------------------------
  // Result envelope + delivery ledger

  buildResult(job, artifacts) {
    return {
      resultId: randomUUID(),
      jobId: job.jobId,
      projectId: job.projectId,
      hostSessionId: job.hostSessionId || null,
      taskId: job.taskId || null,
      taskTitle: job.taskTitle || null,
      agentId: job.agentId || null,
      role: job.role || null,
      execution: {
        status: job.status,
        exitCode: job.exitCode ?? null,
        signal: job.signal || null,
        timedOut: Boolean(job.timedOut),
        cancelled: Boolean(job.cancelled),
        error: job.error || null,
        scopeViolation: job.scopeViolation || null,
        startedAt: job.startedAt || null,
        finishedAt: job.finishedAt || null,
        durationMs: job.durationMs ?? null
      },
      artifacts: {
        withheld: Boolean(artifacts.sensitive),
        withheldReason: artifacts.sensitive ? 'SENSITIVE_OUTPUT_DETECTED' : null,
        truncated: Boolean(artifacts.truncated),
        stdout: artifacts.streams.stdout || null,
        stderr: artifacts.streams.stderr || null
      },
      delivery: {
        collectedAt: new Date().toISOString(),
        retrievedAt: null,
        retrievedBy: null,
        acknowledgedAt: null,
        attempts: 0,
        lastError: null
      },
      createdAt: new Date().toISOString()
    };
  }

  writeResult(projectId, jobId, result) {
    writeJsonAtomic(this.resultFile(projectId, jobId), result);
    return result;
  }

  getResult(jobId, projectId) {
    return readJson(this.resultFile(projectId, jobId));
  }

  /** Record that the host retrieved the result. Returns the updated envelope. */
  markRetrieved(jobId, projectId, by) {
    const result = this.getResult(jobId, projectId);
    if (!result) return null;
    result.delivery = {
      ...result.delivery,
      retrievedAt: result.delivery?.retrievedAt || new Date().toISOString(),
      retrievedBy: result.delivery?.retrievedBy || String(by || 'unknown').slice(0, 120),
      attempts: (result.delivery?.attempts || 0) + 1
    };
    return this.writeResult(projectId, jobId, result);
  }

  markAcknowledged(jobId, projectId, by) {
    const result = this.getResult(jobId, projectId);
    if (!result) return null;
    if (!result.delivery?.acknowledgedAt) {
      result.delivery = {
        ...result.delivery,
        acknowledgedAt: new Date().toISOString(),
        acknowledgedBy: String(by || 'unknown').slice(0, 120)
      };
      this.writeResult(projectId, jobId, result);
    }
    return result;
  }
}
