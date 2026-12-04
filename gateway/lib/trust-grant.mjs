// One-time local Trust Grant for routine, pre-authorized EIMS agent work.
//
// A grant is created only by a human running gateway/trust-grant.mjs on this
// host, in an interactive terminal, after typing TRUST. It is deliberately NOT
// an MCP tool, so an MCP caller can never create, extend, renew or revoke its
// own authority.
//
// A grant is bound to:
//   project id + canonical workspace realpath + branch + HEAD
//   agent id + role + exact relative scope + allowed operations
//   agent-definition fingerprint + routing fingerprint/policy version
//   policy version + expiry + use/timeout limits
//
// The agent/routing fingerprints are authorization facts, not display data.
// Recreating or editing agents.json or model-routing.json after grant creation
// fails closed rather than authorizing a different executable/template/model.
//
// HMAC detects accidental edits and casual tampering. It is NOT an OS boundary:
// a process running as the same Windows user can read the key. This residual
// risk is documented in docs/TRUST_GRANT.md.
//
// Trust Grants cover agent.run only. Gateway/policy/script control surfaces and
// Chat_HAND itself are outside the grantable boundary. read_only grants are
// refused until read confinement exists; manual read_only approvals still work.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { stableStringify } from './audit.mjs';
import { resolveInside, isInside } from './paths.mjs';
import { isInScope } from './scope.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTROL_PLANE_ROOT = path.resolve(HERE, '..', '..');
const ID_RE = /^[a-f0-9-]{36}$/;
const HEX64_RE = /^[a-f0-9]{64}$/i;

export const MAX_GRANT_MINUTES = 1440; // 24 h
export const DEFAULT_GRANT_MINUTES = 120;
export const MAX_GRANT_USES = 50;
export const MAX_GRANT_TIMEOUT_SEC = 900;
export const GRANT_OPERATIONS = Object.freeze(['agent.run']);
export const CONFIRMATION_METHODS = Object.freeze(['interactive_tty_typed_phrase']);

export const DEFAULT_LOCK_TIMEOUT_MS = 5000;
export const DEFAULT_LOCK_STALE_MS = 10000;

// A hard-deny check runs against every segment of a path, not just its first
// component. `value` is always a workspace-relative, forward-slash path.
const GIT_SEGMENT = /^\.git(?:modules|attributes|config)?$/i;
const SEGMENT_DENY = new Set([
  '.github', '.husky', '.claude', '.opencode', '.cursor', '.codex', '.vscode',
  'gateway', 'secrets', '.aws', '.ssh', 'pgdata', 'minio-data', 'production', 'prod-data',
  'claude.md', 'claude.local.md', 'agents.md', 'agents.override.md', 'gemini.md',
  '.cursorrules', '.windsurfrules', '.aider', '.aider.conf.yml', '.aiderignore',
  '.mcp.json', 'mcp.json',
  'opencode.json', 'opencode.jsonc', 'opencode.json5',
  'policy.json', 'agents.json', 'approve.mjs', 'local-control.mjs',
  'trust-grant.mjs', 'trust-grants', 'trust-grant.key',
  'control-plane.mjs', 'auto-approve.json', 'auto-approve.mjs',
  'watch-eimsagentjobs.ps1'
]);
const SECRET_FILE = /\.(?:pem|key|pfx|p12|dpapi)$/i;
const SECRET_ENV = /^\.env(?:\.|$)/i;
const SECRET_ENV_EXAMPLE = /^\.env\.(?:example|sample|template)$/i;
const SECRET_NAME = /^(?:id_rsa|id_ed25519|credentials.*\.json$)/i;
const MODEL_ROUTING = /^model-routing(?:\.verified)?\.json$/i;
const EIMS_MONITOR_SCOPE = /(^|\/)scripts\/agent-monitor(?:\/|$)/i;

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

function normalizeRelative(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function assertFingerprint(value, code) {
  if (!HEX64_RE.test(String(value || ''))) throw new Error(code);
  return String(value).toLowerCase();
}

/** Hash the authorization-relevant part of one agent/role definition. */
export function agentBindingFingerprint(agent, role) {
  const mode = agent?.modes?.[role];
  if (!mode) throw new Error('GRANT_AGENT_MODE_REQUIRED');
  let executableRealPath = agent.executable ?? null;
  try {
    if (typeof agent.executable === 'string' && agent.executable) {
      executableRealPath = fs.realpathSync.native(agent.executable);
    }
  } catch { /* keep the configured string; availability already fails closed */ }
  return crypto.createHash('sha256').update(stableStringify({
    executable: agent.executable ?? null,
    executableRealPath,
    versionArgs: agent.versionArgs ?? [],
    versionPattern: agent.versionPattern ?? null,
    mode: {
      args: mode.args ?? [],
      maxTimeoutSec: mode.maxTimeoutSec ?? null
    }
  })).digest('hex');
}

/** Hash the routing policy facts that decide which model/argv runs. */
export function routingBindingFingerprint(manifest, agentId, role) {
  const entry = manifest?.agents?.[agentId]?.[role];
  if (!entry) throw new Error('GRANT_ROUTING_ENTRY_REQUIRED');
  return crypto.createHash('sha256').update(stableStringify({
    policyVersion: manifest.policyVersion ?? null,
    allowedModels: manifest.allowedModels ?? [],
    entry
  })).digest('hex');
}

/** Non-reversible short reference safe to show in an agent response or job summary. */
export function grantReference(grantId) {
  return crypto.createHash('sha256').update(`trust-grant:${String(grantId || '')}`).digest('hex').slice(0, 16);
}

export function isControlPlaneWorkspace(workspaceRealPath) {
  try {
    const real = fs.realpathSync.native(workspaceRealPath);
    const root = fs.realpathSync.native(CONTROL_PLANE_ROOT);
    // Reject the root, anything inside it, and any parent workspace that
    // contains it (a parent could otherwise reach gateway/scripts by relative path).
    return isInside(root, real) || isInside(real, root);
  } catch {
    return false;
  }
}

export function isGrantHardDenied(relative, { workspaceRealPath = null } = {}) {
  const value = normalizeRelative(relative);
  if (!value || value.includes('\u0000')) return true;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.startsWith('//')) return true;
  const segments = value.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return true;

  for (const segment of segments) {
    if (GIT_SEGMENT.test(segment)) return true;
    if (SEGMENT_DENY.has(segment.toLowerCase())) return true;
    if (MODEL_ROUTING.test(segment)) return true;
    if (SECRET_FILE.test(segment)) return true;
    if (SECRET_NAME.test(segment)) return true;
    if (SECRET_ENV.test(segment) && !SECRET_ENV_EXAMPLE.test(segment)) return true;
    if (/^id_(?:rsa|ed25519)/i.test(segment)) return true;
    if (/^credentials.*\.json$/i.test(segment)) return true;
  }

  // The EIMS Agent Monitor is control/monitor code, not routine writer scope.
  if (EIMS_MONITOR_SCOPE.test(value)) return true;
  // Chat_HAND's own scripts are security-control code, not routine EIMS work.
  if (workspaceRealPath && isControlPlaneWorkspace(workspaceRealPath) && /^scripts(?:\/|$)/i.test(value)) return true;
  return false;
}

function normalizeScope(workspaceRealPath, entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('GRANT_SCOPE_REQUIRED');
  const result = [];
  for (const entry of entries) {
    const resolved = resolveInside(workspaceRealPath, entry);
    if (!resolved.ok) throw new Error(`GRANT_SCOPE_INVALID:${resolved.reason}`);
    const relative = normalizeRelative(resolved.relative);
    if (!relative) throw new Error('GRANT_SCOPE_ROOT_DENIED');
    if (isGrantHardDenied(relative, { workspaceRealPath })) throw new Error('GRANT_SCOPE_HARD_DENIED');
    if (!result.includes(relative)) result.push(relative);
  }
  return result;
}

function assertWorkspace(workspaceRealPath) {
  if (typeof workspaceRealPath !== 'string' || !workspaceRealPath) throw new Error('GRANT_WORKSPACE_REQUIRED');
  const real = fs.realpathSync.native(workspaceRealPath);
  if (!fs.statSync(real).isDirectory()) throw new Error('GRANT_WORKSPACE_NOT_DIRECTORY');
  if (isControlPlaneWorkspace(real)) throw new Error('GRANT_CONTROL_PLANE_FORBIDDEN');
  return real;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ownerProcessAlive(token) {
  const pid = Number(String(token || '').split('-')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user; on this
    // single-user host that is still a live owner we must not steal from.
    return error.code === 'EPERM';
  }
}

export class TrustGrantStore {
  constructor(stateDir, {
    policyVersion,
    audit = null,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    lockStaleMs = DEFAULT_LOCK_STALE_MS
  } = {}) {
    this.dir = path.join(stateDir, 'trust-grants');
    this.keyPath = path.join(stateDir, 'trust-grant.key');
    this.policyVersion = policyVersion === undefined || policyVersion === null ? policyVersion : String(policyVersion);
    this.audit = audit;
    this.lockTimeoutMs = Math.max(50, Number(lockTimeoutMs) || DEFAULT_LOCK_TIMEOUT_MS);
    this.lockStaleMs = Math.max(1, Number(lockStaleMs) || DEFAULT_LOCK_STALE_MS);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  _key() {
    if (fs.existsSync(this.keyPath)) {
      const hex = fs.readFileSync(this.keyPath, 'utf8').trim();
      if (!HEX64_RE.test(hex)) throw new Error('GRANT_KEY_INVALID');
      return Buffer.from(hex, 'hex');
    }
    const key = crypto.randomBytes(32);
    try {
      const fd = fs.openSync(this.keyPath, 'wx', 0o600);
      try { fs.writeFileSync(fd, key.toString('hex'), 'utf8'); } finally { fs.closeSync(fd); }
      return key;
    } catch (error) {
      // Another process won the first-use race; use its key.
      if (error.code !== 'EEXIST') throw error;
      const hex = fs.readFileSync(this.keyPath, 'utf8').trim();
      if (!HEX64_RE.test(hex)) throw new Error('GRANT_KEY_INVALID');
      return Buffer.from(hex, 'hex');
    }
  }

  _file(id) {
    if (!ID_RE.test(String(id || ''))) throw new Error('INVALID_GRANT_ID');
    return path.join(this.dir, `${id}.json`);
  }

  _lock(id) {
    this._file(id);
    return path.join(this.dir, `${id}.lock`);
  }

  // Audit that authorizes new authority must be durable before the authority
  // exists. A missing or failing sink throws, so the caller fails closed
  // instead of leaving a live grant that was never audited. No prompt or secret
  // is ever passed here.
  _auditRequired(entry) {
    if (!this.audit) throw new Error('GRANT_AUDIT_REQUIRED');
    return this.audit.record(entry);
  }

  _auditOptional(entry) {
    if (!this.audit) return false;
    try {
      this.audit.record(entry);
      return true;
    } catch {
      return false;
    }
  }

  _readLock(file) {
    try {
      const stat = fs.statSync(file);
      const token = fs.readFileSync(file, 'utf8').trim();
      return { token, mtimeMs: stat.mtimeMs };
    } catch {
      return null;
    }
  }

  // Take over one lock file only when the exact token observed under the guard
  // is still the owner. A token that changes between observation and rename is
  // restored, never deleted. This keeps takeover from stealing a fresh lock.
  _takeOverIfStale(file) {
    const first = this._readLock(file);
    if (!first || Date.now() - first.mtimeMs <= this.lockStaleMs) return false;
    const second = this._readLock(file);
    if (!second || second.token !== first.token || second.mtimeMs !== first.mtimeMs) return false;
    if (!second.token) return false;
    // Do not steal a lock whose owner process is still alive (for example a
    // slow audit write); stale means both old and ownerless.
    if (ownerProcessAlive(second.token)) return false;

    const stale = `${file}.stale-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.renameSync(file, stale);
    } catch {
      return false;
    }
    const moved = this._readLock(stale);
    if (!moved || moved.token !== first.token) {
      try {
        if (!fs.existsSync(file)) fs.renameSync(stale, file);
        else fs.rmSync(stale, { force: true });
      } catch { /* leave quarantine for the next operator */ }
      return false;
    }
    try { fs.rmSync(stale, { force: true }); } catch { /* noop */ }
    return true;
  }

  _reclaimStale(lock) {
    const guard = `${lock}.reclaim`;
    const guardToken = `${process.pid}-${crypto.randomUUID()}`;
    let acquired = false;
    try {
      const fd = fs.openSync(guard, 'wx', 0o600);
      try { fs.writeFileSync(fd, guardToken, 'utf8'); } finally { fs.closeSync(fd); }
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      this._takeOverIfStale(guard);
      return;
    }
    try {
      this._takeOverIfStale(lock);
    } finally {
      try {
        const current = this._readLock(guard);
        if (current && current.token === guardToken) fs.rmSync(guard, { force: true });
      } catch { /* noop */ }
    }
  }

  async _withLock(id, fn) {
    const lock = this._lock(id);
    const token = `${process.pid}-${crypto.randomUUID()}`;
    const deadline = Date.now() + this.lockTimeoutMs;
    let attempt = 0;
    let acquired = false;
    while (Date.now() <= deadline) {
      try {
        const fd = fs.openSync(lock, 'wx', 0o600);
        try { fs.writeFileSync(fd, token, 'utf8'); } finally { fs.closeSync(fd); }
        acquired = true;
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        this._reclaimStale(lock);
        attempt += 1;
        // Await a timer instead of Atomics.wait so a contended gateway still
        // serves other requests/monitor ticks while one grant is locked.
        const backoff = Math.min(200, 5 * 2 ** Math.min(attempt, 5));
        await delay(backoff + Math.floor(Math.random() * 5));
      }
    }
    if (!acquired) throw new Error('GRANT_LOCK_BUSY');
    try {
      return await fn();
    } finally {
      try {
        // Release only the lock this process still owns. A lock reclaimed by a
        // different owner is never deleted by the losing waiter.
        const current = this._readLock(lock);
        if (current && current.token === token) fs.rmSync(lock, { force: true });
      } catch { /* lock already gone or replaced */ }
    }
  }

  get(id) {
    try { return JSON.parse(fs.readFileSync(this._file(id), 'utf8')); } catch { return null; }
  }

  list() {
    try {
      return fs.readdirSync(this.dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    } catch {
      return [];
    }
  }

  create({
    projectId,
    workspaceRealPath,
    branch,
    head,
    agentId,
    role,
    scope,
    operations = ['agent.run'],
    minutes = DEFAULT_GRANT_MINUTES,
    maxUses = 20,
    maxTimeoutSec = 600,
    createdBy = null,
    confirmationMethod = null,
    agentFingerprint,
    routingFingerprint,
    routingPolicyVersion
  }) {
    if (!projectId || !agentId) throw new Error('GRANT_BINDING_REQUIRED');
    if (role !== 'writer' && role !== 'read_only') throw new Error('GRANT_ROLE_INVALID');
    // Read confinement does not exist yet. A read_only grant would assert a
    // boundary the gateway cannot enforce, so it is refused outright. Manual
    // read_only agent runs (with a human approval) are unaffected.
    if (role === 'read_only') throw new Error('GRANT_READ_ONLY_DISABLED');
    if (!branch || !head) throw new Error('GRANT_GIT_BINDING_REQUIRED');
    if (!routingPolicyVersion) throw new Error('GRANT_ROUTING_BINDING_REQUIRED');
    if (!CONFIRMATION_METHODS.includes(confirmationMethod)) {
      throw new Error('GRANT_CONFIRMATION_METHOD_INVALID');
    }
    const workspace = assertWorkspace(workspaceRealPath);
    const normalizedScope = normalizeScope(workspace, scope);
    const allowed = new Set(GRANT_OPERATIONS);
    const normalizedOps = [...new Set(operations.map(String))];
    if (normalizedOps.length === 0 || normalizedOps.some((op) => !allowed.has(op))) {
      throw new Error('GRANT_OPERATION_NOT_ALLOWED');
    }
    const ttl = Number(minutes);
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_GRANT_MINUTES) throw new Error('GRANT_TTL_INVALID');
    const uses = Number(maxUses);
    if (!Number.isInteger(uses) || uses < 1 || uses > MAX_GRANT_USES) throw new Error('GRANT_MAX_USES_INVALID');
    const timeout = Number(maxTimeoutSec);
    if (!Number.isInteger(timeout) || timeout < 10 || timeout > MAX_GRANT_TIMEOUT_SEC) throw new Error('GRANT_TIMEOUT_INVALID');

    const key = this._key();
    const createdAt = Date.now();
    const record = {
      grantId: crypto.randomUUID(),
      status: 'active',
      projectId: String(projectId),
      workspaceRealPath: workspace,
      branch: String(branch),
      head: String(head),
      agentId: String(agentId),
      role,
      scope: normalizedScope,
      operations: normalizedOps,
      agentFingerprint: assertFingerprint(agentFingerprint, 'GRANT_AGENT_BINDING_REQUIRED'),
      routingFingerprint: assertFingerprint(routingFingerprint, 'GRANT_ROUTING_BINDING_REQUIRED'),
      routingPolicyVersion: String(routingPolicyVersion),
      maxUses: uses,
      uses: 0,
      maxTimeoutSec: timeout,
      policyVersion: this.policyVersion,
      minutes: ttl,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + Math.round(ttl * 60000)).toISOString(),
      expiresAtMs: createdAt + Math.round(ttl * 60000),
      createdBy: createdBy ? String(createdBy).slice(0, 200) : null,
      confirmationMethod: confirmationMethod || null,
      revokedAt: null,
      lastUsedAt: null
    };
    record.hmac = sign(key, record);

    // Required audit first: if this throws, no grant file exists and no
    // authority was created. If the write below then fails, the audit only
    // overstates a grant that was never activated (fail-safe).
    this._auditRequired({
      event: 'trust_grant.created',
      grantId: record.grantId,
      grantRef: grantReference(record.grantId),
      projectId: record.projectId,
      agentId: record.agentId,
      role: record.role,
      scope: record.scope,
      operations: record.operations,
      branch: record.branch,
      head: record.head,
      policyVersion: record.policyVersion,
      routingPolicyVersion: record.routingPolicyVersion,
      agentFingerprint: record.agentFingerprint,
      routingFingerprint: record.routingFingerprint,
      expiresAt: record.expiresAt,
      maxUses: record.maxUses,
      maxTimeoutSec: record.maxTimeoutSec,
      createdBy: record.createdBy,
      confirmationMethod: record.confirmationMethod,
      result: 'created'
    });

    try {
      atomicWrite(this._file(record.grantId), record);
    } catch (error) {
      this._auditOptional({
        event: 'trust_grant.create_failed',
        grantId: record.grantId,
        grantRef: grantReference(record.grantId),
        projectId: record.projectId,
        agentId: record.agentId,
        role: record.role,
        error: String(error.code || error.message || error).slice(0, 200),
        result: 'failed'
      });
      throw error;
    }
    return record;
  }

  _verifyRecord(record, key, facts) {
    if (!record) return 'GRANT_NOT_FOUND';
    if (!sameHex(record.hmac, sign(key, record))) return 'GRANT_INTEGRITY_FAILED';
    if (record.status === 'revoked') return 'GRANT_REVOKED';
    if (record.status !== 'active') return `GRANT_NOT_ACTIVE:${record.status}`;
    if (!Number.isFinite(record.expiresAtMs) || Date.now() > record.expiresAtMs) return 'GRANT_EXPIRED';
    if (record.role === 'read_only') return 'GRANT_READ_ONLY_DISABLED';
    if (record.policyVersion !== this.policyVersion) return 'GRANT_POLICY_DRIFT';
    if (record.projectId !== facts.projectId) return 'GRANT_PROJECT_MISMATCH';
    if (!facts.workspaceRealPath || !record.workspaceRealPath
        || record.workspaceRealPath.toLowerCase() !== String(facts.workspaceRealPath).toLowerCase()) {
      return 'GRANT_WORKSPACE_MISMATCH';
    }
    if (!facts.branch || record.branch !== facts.branch) return 'GRANT_BRANCH_MISMATCH';
    if (!facts.head || record.head !== facts.head) return 'GRANT_HEAD_MISMATCH';
    if (record.agentId !== facts.agentId) return 'GRANT_AGENT_MISMATCH';
    if (record.role !== facts.role) return 'GRANT_ROLE_MISMATCH';
    if (!facts.agentFingerprint || record.agentFingerprint !== facts.agentFingerprint) {
      return 'GRANT_AGENT_DRIFT';
    }
    if (!facts.routingPolicyVersion
        || record.routingPolicyVersion !== facts.routingPolicyVersion
        || !facts.routingFingerprint
        || record.routingFingerprint !== facts.routingFingerprint) {
      return 'GRANT_ROUTING_DRIFT';
    }
    if (!Array.isArray(record.operations) || !record.operations.includes(facts.operation)) {
      return 'GRANT_OPERATION_NOT_ALLOWED';
    }
    if (facts.timeoutSec && Number(facts.timeoutSec) > Number(record.maxTimeoutSec)) {
      return 'GRANT_TIMEOUT_LIMIT';
    }
    if (Number(record.uses || 0) >= Number(record.maxUses)) return 'GRANT_USE_LIMIT';

    const requested = Array.isArray(facts.scope) ? facts.scope.map(normalizeRelative).filter(Boolean) : [];
    if (record.role === 'writer') {
      if (requested.length === 0) return 'GRANT_SCOPE_REQUIRED';
      for (const entry of requested) {
        if (isGrantHardDenied(entry, { workspaceRealPath: record.workspaceRealPath })) {
          return 'GRANT_SCOPE_HARD_DENIED';
        }
        // Re-canonicalize every requested scope entry against the canonical
        // workspace root so a symlink/junction planted after grant creation
        // cannot escape the approved scope.
        const resolved = resolveInside(record.workspaceRealPath, entry);
        if (!resolved.ok) return `GRANT_SCOPE_INVALID:${resolved.reason}`;
        const canonicalEntry = normalizeRelative(resolved.relative);
        if (!canonicalEntry) return 'GRANT_SCOPE_ROOT_DENIED';
        if (isGrantHardDenied(canonicalEntry, { workspaceRealPath: record.workspaceRealPath })) {
          return 'GRANT_SCOPE_HARD_DENIED';
        }
        if (typeof facts.protectedWriteMatcher === 'function' && facts.protectedWriteMatcher(canonicalEntry)) {
          return 'GRANT_SCOPE_PROTECTED_BY_PROJECT';
        }
        if (!isInScope(canonicalEntry, record.scope)) return 'GRANT_SCOPE_OUTSIDE';
      }
    } else {
      const cwd = normalizeRelative(facts.cwd || '.');
      if (!cwd || cwd === '..' || cwd.startsWith('../') || cwd.startsWith('/') || /^[A-Za-z]:/.test(cwd)) {
        return 'GRANT_CWD_INVALID';
      }
      if (!isInScope(cwd === '.' ? '' : cwd, record.scope)) return 'GRANT_CWD_OUTSIDE';
    }
    return null;
  }

  /** Non-consuming verification. */
  verify(id, facts) {
    const record = this.get(id);
    if (!record) return { ok: false, reason: 'GRANT_NOT_FOUND' };
    const reason = this._verifyRecord(record, this._key(), facts);
    if (reason) return { ok: false, reason };
    return { ok: true, grant: record };
  }

  /** Verify and consume one use atomically. */
  async use(id, facts) {
    try {
      return await this._withLock(id, () => {
        const record = this.get(id);
        if (!record) return { ok: false, reason: 'GRANT_NOT_FOUND' };
        const reason = this._verifyRecord(record, this._key(), facts);
        if (reason) {
          if (reason === 'GRANT_EXPIRED' && record.status === 'active') {
            record.status = 'expired';
            record.expiredAt = new Date().toISOString();
            record.hmac = sign(this._key(), record);
            atomicWrite(this._file(id), record);
            this._auditOptional({
              event: 'trust_grant.expired',
              grantId: id,
              grantRef: grantReference(id),
              projectId: record.projectId,
              agentId: record.agentId,
              role: record.role,
              result: 'expired'
            });
          }
          return { ok: false, reason };
        }

        const nextUses = Number(record.uses || 0) + 1;
        // Required audit before consumption. A failure leaves the use
        // unconsumed, so no agent can start under unaudited authority.
        try {
          this._auditRequired({
            event: 'trust_grant.used',
            grantId: id,
            grantRef: grantReference(id),
            projectId: record.projectId,
            agentId: record.agentId,
            role: record.role,
            scope: record.scope,
            cwd: facts.cwd || null,
            timeoutSec: facts.timeoutSec ?? null,
            branch: record.branch,
            head: record.head,
            policyVersion: record.policyVersion,
            routingPolicyVersion: record.routingPolicyVersion,
            uses: nextUses,
            maxUses: record.maxUses,
            expiresAt: record.expiresAt,
            jobId: facts.jobId || null,
            result: 'authorized'
          });
        } catch (error) {
          return { ok: false, reason: `GRANT_AUDIT_FAILED:${String(error.code || error.message || error).slice(0, 80)}` };
        }

        record.uses = nextUses;
        record.lastUsedAt = new Date().toISOString();
        record.hmac = sign(this._key(), record);
        atomicWrite(this._file(id), record);
        return { ok: true, grant: record };
      });
    } catch (error) {
      if (error && error.message === 'GRANT_LOCK_BUSY') return { ok: false, reason: 'GRANT_LOCK_BUSY' };
      throw error;
    }
  }

  async revoke(id, { note = '', confirmationMethod = null } = {}) {
    return this._withLock(id, () => {
      const record = this.get(id);
      if (!record) return { ok: false, reason: 'GRANT_NOT_FOUND' };
      if (record.status === 'revoked') return { ok: true, grant: record };
      if (record.status === 'expired') return { ok: false, reason: 'GRANT_EXPIRED' };
      record.status = 'revoked';
      record.revokedAt = new Date().toISOString();
      record.note = String(note || '').slice(0, 500);
      record.hmac = sign(this._key(), record);
      atomicWrite(this._file(id), record);
      // The revocation is already effective (the safe direction). If audit is
      // unavailable, report that instead of silently claiming a clean audit.
      const audited = this._auditOptional({
        event: 'trust_grant.revoked',
        grantId: id,
        grantRef: grantReference(id),
        projectId: record.projectId,
        agentId: record.agentId,
        role: record.role,
        note: record.note,
        uses: record.uses,
        maxUses: record.maxUses,
        confirmationMethod: confirmationMethod && CONFIRMATION_METHODS.includes(confirmationMethod)
          ? confirmationMethod
          : null,
        result: 'revoked'
      });
      return audited
        ? { ok: true, grant: record }
        : { ok: true, grant: record, auditError: 'AUDIT_WRITE_FAILED' };
    });
  }

  async revokeAll({ note = '', confirmationMethod = null } = {}) {
    const revoked = [];
    const auditErrors = [];
    for (const record of this.list()) {
      if (record.status !== 'active') continue;
      const result = await this.revoke(record.grantId, { note, confirmationMethod });
      if (result.ok) revoked.push(record.grantId);
      if (result.auditError) auditErrors.push(record.grantId);
    }
    return { revoked, auditErrors };
  }
}
