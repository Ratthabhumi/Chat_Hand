// Explicit agent registry. Executables and argument templates are configuration,
// never caller input. An agent is usable only when its executable resolves to a
// file and its version probe succeeds.
//
// The probe result is cached briefly so broker status and agent.list share one
// snapshot. Every result carries probe metadata (checkedAt, cached, cacheAgeMs,
// exit/signal/error) so callers can distinguish live failure from cached state.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const AGENT_CACHE_MS = 5000;
const DEFAULT_PROBE_TIMEOUT_MS = 15000;
const MAX_PROBE_TIMEOUT_MS = 60000;
const MAX_CACHE_MS = 60000;
const cache = new Map();

function logicalNow(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.floor(number) : Date.now();
}

function sanitizeSample(value) {
  return String(value || '').replace(/[\u0000-\u001F\u007F]/g, '?').slice(0, 160);
}

export function loadAgents(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw.agents !== 'object') {
    throw new Error('AGENT_REGISTRY_INVALID');
  }
  return raw.agents;
}

export function verifyAgent(agentId, agent, {
  force = false,
  env = undefined,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  cacheTtlMs = AGENT_CACHE_MS,
  now = undefined
} = {}) {
  // An explicit `now` is a logical clock for deterministic tests. Without it,
  // the cache generation is stamped when the probe *finishes*, so a probe that
  // takes longer than the cache TTL cannot be born stale.
  const explicitClock = now !== undefined;
  const lookupAt = explicitClock ? logicalNow(now) : Date.now();
  const ttlMs = Math.min(MAX_CACHE_MS, Math.max(0, Number(cacheTtlMs) || 0));
  // A reloaded registry that reuses an id for a different executable must not
  // inherit the previous verdict.
  const executableKey = typeof agent?.executable === 'string' ? agent.executable : '';
  const cacheKey = `${agentId}\u0000${executableKey}`;
  const cached = cache.get(cacheKey);
  const age = cached ? lookupAt - cached.at : -1;
  // A negative age means the clock moved backwards; re-probe instead of serving
  // a result that may be arbitrarily old.
  if (!force && cached && age >= 0 && age < Math.min(cached.ttlMs, ttlMs)) {
    return {
      ...cached.value,
      probe: {
        ...cached.value.probe,
        cached: true,
        cacheAgeMs: age
      }
    };
  }

  const result = {
    agentId,
    available: false,
    status: 'unavailable',
    version: null,
    reason: null,
    probe: {
      checkedAt: new Date(lookupAt).toISOString(),
      cached: false,
      cacheAgeMs: 0,
      durationMs: 0,
      executable: agent?.executable || null,
      realPath: null,
      exitCode: null,
      signal: null,
      errorCode: null,
      timedOut: false,
      outputBytes: 0,
      outputSample: null
    }
  };

  const finish = () => {
    const at = explicitClock ? lookupAt : Date.now();
    result.probe.checkedAt = new Date(at).toISOString();
    cache.set(cacheKey, { at, ttlMs, value: result });
    return result;
  };

  if (!agent || agent.executable === undefined || agent.executable === null || agent.executable === '') {
    result.status = 'unconfigured';
    result.reason = agent?.unavailableReason || 'EXECUTABLE_NOT_CONFIGURED';
    return finish();
  }
  if (typeof agent.executable !== 'string') {
    result.status = 'unconfigured';
    result.reason = 'EXECUTABLE_INVALID_TYPE';
    return finish();
  }

  // Resolve before spawning. This catches a missing path, a directory, and a
  // broken reparse point separately from a process launch failure.
  let resolvedExecutable;
  try {
    const real = fs.realpathSync.native(agent.executable);
    resolvedExecutable = real;
    result.probe.realPath = real;
    const stat = fs.statSync(real);
    if (!stat.isFile()) {
      result.status = 'not_file';
      result.reason = 'EXECUTABLE_NOT_FILE';
      return finish();
    }
  } catch (error) {
    result.status = 'not_found';
    result.reason = error.code === 'ENOENT' ? 'EXECUTABLE_NOT_FOUND' : `EXECUTABLE_RESOLVE_FAILED:${error.code || 'UNKNOWN'}`;
    return finish();
  }

  // Spawn the resolved absolute path. The runner launches the configured
  // path, so probing the raw string (which could resolve via PATH or a
  // different cwd) would not prove the launch path.
  const started = Date.now();
  const effectiveTimeout = Math.min(
    MAX_PROBE_TIMEOUT_MS,
    Math.max(100, Number(timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS)
  );
  let probe;
  try {
    probe = spawnSync(resolvedExecutable, agent.versionArgs || ['--version'], {
      timeout: effectiveTimeout,
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      env: env || undefined
    });
  } catch (error) {
    result.status = 'spawn_error';
    result.reason = `VERSION_PROBE_FAILED:${error.code || error.message}`;
    result.probe.durationMs = Date.now() - started;
    return finish();
  }

  const stdout = String(probe.stdout || '');
  const stderr = String(probe.stderr || '');
  const output = `${stdout}\n${stderr}`.trim();
  result.probe.durationMs = Date.now() - started;
  result.probe.exitCode = probe.status;
  result.probe.signal = probe.signal || null;
  result.probe.errorCode = probe.error ? probe.error.code || 'UNKNOWN' : null;
  result.probe.timedOut = Boolean(probe.error && probe.error.code === 'ETIMEDOUT');
  result.probe.outputBytes = Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(stderr, 'utf8');

  if (probe.error) {
    if (probe.error.code === 'ETIMEDOUT') {
      result.status = 'timeout';
      result.reason = 'VERSION_PROBE_TIMEOUT';
    } else {
      result.status = 'spawn_error';
      result.reason = `VERSION_PROBE_SPAWN_ERROR:${probe.error.code || 'UNKNOWN'}`;
    }
    return finish();
  }
  if (probe.signal) {
    result.status = 'signal';
    result.reason = `VERSION_PROBE_SIGNAL:${probe.signal}`;
    return finish();
  }
  if (probe.status === null) {
    result.status = 'no_exit';
    result.reason = 'VERSION_PROBE_NO_EXIT';
    return finish();
  }
  if (probe.status !== 0) {
    result.status = 'nonzero_exit';
    result.reason = `VERSION_PROBE_EXIT_${probe.status}`;
    return finish();
  }
  if (!output) {
    result.status = 'malformed_version';
    result.reason = 'VERSION_OUTPUT_EMPTY';
    return finish();
  }
  if (agent.versionPattern) {
    let pattern;
    try {
      pattern = new RegExp(agent.versionPattern);
    } catch {
      result.status = 'malformed_version';
      result.reason = 'VERSION_PATTERN_INVALID';
      return finish();
    }
    if (!pattern.test(output)) {
      result.status = 'malformed_version';
      result.reason = 'VERSION_PATTERN_MISMATCH';
      result.probe.outputSample = sanitizeSample(output);
      return finish();
    }
  }

  result.available = true;
  result.status = 'available';
  result.version = output.split(/\r?\n/)[0].slice(0, 120);
  return finish();
}

export function listAgents(agents, options = {}) {
  return Object.entries(agents).map(([agentId, agent]) => ({
    agentId,
    displayName: agent.displayName || agentId,
    modes: Object.keys(agent.modes || {}),
    ...verifyAgent(agentId, agent, options)
  }));
}

export function buildAgentPlan(agentId, agent, role, prompt, { maxPromptChars = 20000 } = {}) {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new Error('PROMPT_REQUIRED');
  }
  if (prompt.length > maxPromptChars || prompt.includes('\u0000')) {
    throw new Error('PROMPT_REJECTED');
  }
  const mode = agent.modes?.[role];
  if (!mode) throw new Error(`ROLE_NOT_SUPPORTED:${role}`);
  const args = (mode.args || []).map((arg) => (arg === '{prompt}' ? prompt : arg));
  if (args.some((arg) => arg.includes('{') && arg.includes('}') && arg !== prompt)) {
    throw new Error('UNRESOLVED_AGENT_TEMPLATE');
  }
  return {
    command: agent.executable,
    args,
    timeoutMs: Math.min(Number(mode.maxTimeoutSec) || 600, 1800) * 1000,
    role,
    agentId
  };
}

export function agentPlanSummary(plan) {
  return path.basename(plan.command);
}
