#!/usr/bin/env node
// Chat_Hand MCP control plane for EIMS.
//
// Transport: stdio, newline-delimited JSON-RPC 2.0 (MCP 2025-06-18).
// Exposure:  exactly the tools declared in TOOLS below. DWB/Desktop Commander
//            process and config tools are never proxied, never discovered, and
//            never dispatchable.
// Boundary:  one canonical workspace root; every path is canonicalized through
//            gateway/lib/paths.mjs (junctions/symlinks/traversal/UNC/ADS denied).
// Writes:    single-use local approval only, issued out-of-band by approve.mjs.
// Audit:     JSONL under <state>/audit, secrets redacted.
//
// This server is intended to be the MCP command attached to the existing OpenAI
// Secure MCP Tunnel, e.g.
//   tunnel-client init --sample sample_mcp_stdio_local --profile chathand-eims \
//     --tunnel-id tunnel_... --mcp-command "node <repo>\\gateway\\control-plane.mjs"

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { canonicalRoot, resolveInside, isInside, looksBinary } from './lib/paths.mjs';
import { AuditLog, hashPayload } from './lib/audit.mjs';
import { ApprovalGate } from './lib/approvals.mjs';
import { CommandPolicy } from './lib/commands.mjs';
import { resolveStateDir, ensureStateDir } from './lib/state.mjs';
import { loadProjects, selectProject, isDeniedRelative as projectDenied, isProtectedWriteRelative, relativeTo } from './lib/profiles.mjs';
import { LockManager } from './lib/locks.mjs';
import { loadAgents, listAgents, verifyAgent, buildAgentPlan, AGENT_CACHE_MS } from './lib/agents.mjs';
import { loadRouting, checkRouting, readPreflight, providerOf } from './lib/routing.mjs';
import { snapshotWorkspace, diffManifest, isInScope } from './lib/scope.mjs';
import { JobStore, ACTIVE_STATUSES, TERMINAL_STATUSES, lifecycleOf, detectSensitive } from './lib/job-store.mjs';
import { createMonitor } from './lib/job-monitor.mjs';
import { createAgentMonitorManager } from './lib/agent-monitor-manager.mjs';
import { createWindowsMonitorAdapter } from './lib/monitor-process.mjs';
import { evaluatePolicy, DECISION } from './lib/auto-approve.mjs';
import { LeaseStore } from './lib/lease.mjs';
import {
  TrustGrantStore, agentBindingFingerprint, routingBindingFingerprint,
  grantReference, isGrantHardDenied
} from './lib/trust-grant.mjs';
import { createToolCatalog, classifyJsonRpcMessage, computeCatalogHash } from './lib/mcp-catalog.mjs';
import {
  classifyCapability, readConfinementConfig, verifyConfinedReadOnlyCommand
} from './lib/read-only-confinement.mjs';
import { evaluateDiagnostics } from './lib/diagnostics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT_RUNNER = path.join(HERE, 'lib', 'agent-runner.mjs');
const POLICY_PATH = process.env.CHATHAND_POLICY || path.join(HERE, 'policy.json');
const policy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));

const STATE_DIR = ensureStateDir(resolveStateDir(policy));
const PROJECTS_DIR = process.env.CHATHAND_PROJECTS_DIR || path.join(HERE, 'projects');
const AGENTS_FILE = process.env.CHATHAND_AGENTS_FILE || path.join(HERE, 'agents.json');
const PROJECTS = loadProjects(PROJECTS_DIR, { workspaceOverride: process.env.CHATHAND_WORKSPACE });
const DEFAULT_PROJECT = process.env.CHATHAND_PROJECT || policy.defaultProject || 'eims';
const DEFAULT_PROJECT_PROFILE = selectProject(PROJECTS, DEFAULT_PROJECT);
const AGENTS = loadAgents(AGENTS_FILE);

// Model routing: one source of truth, fail closed. The registry is only the argv
// template; every launch must prove the argv matches the policy.
const ROUTING_FILE = process.env.CHATHAND_ROUTING || path.join(HERE, 'model-routing.json');
const ROUTING_PREFLIGHT_FILE = process.env.CHATHAND_ROUTING_PREFLIGHT || path.join(HERE, 'model-routing.verified.json');
const ROUTING = loadRouting(ROUTING_FILE);
const ROUTING_PREFLIGHT = readPreflight(ROUTING_PREFLIGHT_FILE, ROUTING.manifest?.policyVersion || null);

function routingFor(agentId, role) {
  const entry = ROUTING.manifest?.agents?.[agentId]?.[role] || null;
  const templateArgs = AGENTS[agentId]?.modes?.[role]?.args || [];
  const check = ROUTING.ok
    ? checkRouting(ROUTING.manifest, agentId, role, templateArgs, templateArgs)
    : { ok: false, code: 'MODEL_CONFIG_INVALID', detail: (ROUTING.errors || [])[0] || 'routing manifest invalid' };
  return {
    role,
    model: entry?.model ?? null,
    provider: entry?.model ? providerOf(entry.model) : null,
    modelSource: entry?.modelSource || null,
    // null means "no model was checked" (a CLI-default agent), never "allowed".
    allowlisted: entry?.model ? check.ok : null,
    routingConsistent: check.ok,
    code: check.ok ? null : check.code,
    detail: check.ok ? null : check.detail,
    timeoutSec: entry?.timeoutSec ?? null,
    preflightPassed: ROUTING_PREFLIGHT.passed,
    preflightStale: ROUTING_PREFLIGHT.stale,
    preflightVerifiedAt: ROUTING_PREFLIGHT.verifiedAt,
    liveSmoke: ROUTING_PREFLIGHT.liveSmoke,
    outputTokenCap: 'unsupported'
  };
}

// Re-read the authorization facts a Trust Grant is bound to. The registry and
// routing manifest are reloaded from disk (not just the startup copy), so a
// mid-run edit fails closed. The in-memory plan must match disk as well, or the
// grant would authorize the old argv while the new file says something else.
function currentGrantBinding(agentId, role) {
  try {
    const agents = loadAgents(AGENTS_FILE);
    const routing = loadRouting(ROUTING_FILE);
    if (!routing.ok) return { ok: false, reason: 'GRANT_ROUTING_INVALID' };
    const agent = agents[agentId];
    if (!agent || !agent.modes?.[role]) return { ok: false, reason: 'GRANT_AGENT_MISMATCH' };
    const diskAgent = agentBindingFingerprint(agent, role);
    const memoryAgent = agentBindingFingerprint(AGENTS[agentId], role);
    if (diskAgent !== memoryAgent) return { ok: false, reason: 'GRANT_AGENT_DRIFT' };
    if (!ROUTING.manifest) return { ok: false, reason: 'GRANT_ROUTING_INVALID' };
    const diskRouting = routingBindingFingerprint(routing.manifest, agentId, role);
    const memoryRouting = routingBindingFingerprint(ROUTING.manifest, agentId, role);
    if (diskRouting !== memoryRouting) return { ok: false, reason: 'GRANT_ROUTING_DRIFT' };
    return {
      ok: true,
      agentFingerprint: memoryAgent,
      routingFingerprint: memoryRouting,
      routingPolicyVersion: routing.manifest.policyVersion
    };
  } catch (error) {
    return { ok: false, reason: `GRANT_BINDING_UNAVAILABLE:${String(error.code || error.message || error).slice(0, 80)}` };
  }
}

function grantBindingDrift(grant, repo, binding) {
  if (!grant) return 'GRANT_NOT_FOUND';
  if (!repo) return 'GRANT_REPO_UNAVAILABLE';
  if (repo.branch !== grant.branch) return 'GRANT_BRANCH_MISMATCH';
  if (repo.head !== grant.head) return 'GRANT_HEAD_MISMATCH';
  if (!binding.ok) return binding.reason;
  if (binding.agentFingerprint !== grant.agentFingerprint) return 'GRANT_AGENT_DRIFT';
  if (binding.routingPolicyVersion !== grant.routingPolicyVersion) return 'GRANT_ROUTING_DRIFT';
  if (binding.routingFingerprint !== grant.routingFingerprint) return 'GRANT_ROUTING_DRIFT';
  return null;
}

const LIMITS = {
  maxReadBytes: 262144,
  maxSearchResults: 100,
  maxSearchFiles: 4000,
  maxInspectEntries: 500,
  maxArtifactBytes: 524288,
  maxJobSeconds: 120,
  maxAgentSeconds: 900,
  maxPatchFiles: 20,
  ...(policy.limits || {})
};

const SKIP_DIRS = new Set(policy.skipDirectoryNames || []);
// Snapshots must use the policy exclusions, except `.git`: snapshotWorkspace has
// special handling that keeps `.git/config` and `.git/hooks` visible so a write
// there is still detected. An empty set here walked venv/clients/dist (~97k
// files in the EIMS workspace) and could block a launch for minutes.
const SNAPSHOT_SKIP_DIRS = new Set([...SKIP_DIRS].filter((name) => name !== '.git'));
const audit = new AuditLog(STATE_DIR);
const approvals = new ApprovalGate(STATE_DIR, { ttlSeconds: policy.approvalTtlSeconds || 300 });
const LOCKS = new LockManager(STATE_DIR);
const LEASES = new LeaseStore(STATE_DIR, { policyVersion: policy.version });
const TRUST_GRANTS = new TrustGrantStore(STATE_DIR, { policyVersion: policy.version, audit });
const AUTO_APPROVE_FILE = path.join(STATE_DIR, 'auto-approve.json');
const AUTO_APPROVE_MODES = new Set(['manual', 'tier1', 'tier2']);

// Fail closed: missing/invalid mode or policy drift means manual approval.
function currentAutoApproveMode() {
  if (process.env.CHATHAND_AUTO_APPROVE === '0') return { mode: 'manual', reason: 'kill_switch' };
  try {
    const config = JSON.parse(fs.readFileSync(AUTO_APPROVE_FILE, 'utf8'));
    if (config.policyVersion !== policy.version || !AUTO_APPROVE_MODES.has(config.mode)) {
      return { mode: 'manual', reason: 'invalid_or_policy_drift' };
    }
    return { mode: config.mode, reason: 'configured' };
  } catch {
    return { mode: 'manual', reason: 'not_configured' };
  }
}

// Auto Job Relay: durable job store + background monitor. The monitor runs in
// this process but observes runner-owned files, so an MCP restart adopts a live
// job instead of killing it.
const RELAY = {
  waitDefaultMs: 30000,
  waitMaxMs: 40000,
  inlineBytes: 8192,
  heartbeatStaleMs: 30000,
  monitorIntervalMs: 1000,
  queuedGraceMs: 60000,
  finalizeLockMs: 90000,
  ...(policy.relay || {})
};
RELAY.waitDefaultMs = Math.max(1000, Math.min(Number(RELAY.waitDefaultMs) || 30000, 40000));
RELAY.waitMaxMs = Math.max(RELAY.waitDefaultMs, Math.min(Number(RELAY.waitMaxMs) || 40000, 45000));
// Test/operations overrides. These are read from the launching environment (the
// tunnel profile), never from an MCP caller.
if (Number(process.env.CHATHAND_RELAY_STALE_MS) > 0) RELAY.heartbeatStaleMs = Number(process.env.CHATHAND_RELAY_STALE_MS);
if (Number(process.env.CHATHAND_RELAY_MONITOR_MS) > 0) RELAY.monitorIntervalMs = Number(process.env.CHATHAND_RELAY_MONITOR_MS);
const STORE = new JobStore(STATE_DIR, { limits: LIMITS, policy: RELAY });
const INSTANCE_ID = randomUUID();

// Trigger C: auto-launch the EIMS Agent Monitor TUI when a Claude Code/OpenCode
// job becomes running. The monitor is a read-only local observer; failing to
// launch it must never affect the agent job.
function resolveDefaultMonitorScriptPath() {
  const candidates = [];
  if (policy.monitor && typeof policy.monitor.scriptPath === 'string' && policy.monitor.scriptPath) {
    candidates.push(policy.monitor.scriptPath);
  }
  const eimsProfile = PROJECTS.get('eims') || DEFAULT_PROJECT_PROFILE;
  if (eimsProfile && eimsProfile.workspace) {
    candidates.push(path.join(eimsProfile.workspace, 'scripts', 'agent-monitor', 'Watch-EimsAgentJobs.ps1'));
  }
  candidates.push('C:\\Users\\MewMew\\Desktop\\Co-op\\EIMS\\scripts\\agent-monitor\\Watch-EimsAgentJobs.ps1');
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

const MONITOR = {
  enabled: process.platform === 'win32',
  agents: ['claude_code', 'opencode'],
  scriptPath: resolveDefaultMonitorScriptPath(),
  launcherPath: path.join(HERE, 'scripts', 'monitor-launch.ps1'),
  idleGraceMs: 5000,
  pollSeconds: 2,
  maxRelaunchAttempts: 3,
  disabledReason: process.platform === 'win32' ? null : 'UNSUPPORTED_PLATFORM',
  ...(policy.monitor || {})
};
if (policy.monitor && policy.monitor.enabled === false && !MONITOR.disabledReason) {
  MONITOR.disabledReason = 'DISABLED_BY_POLICY';
}
if (process.env.CHATHAND_MONITOR === '0') {
  MONITOR.enabled = false;
  MONITOR.disabledReason = 'DISABLED_BY_ENV';
}
if (Number(process.env.CHATHAND_MONITOR_IDLE_MS) >= 0) MONITOR.idleGraceMs = Number(process.env.CHATHAND_MONITOR_IDLE_MS);
if (process.env.CHATHAND_MONITOR_AGENTS) {
  MONITOR.agents = process.env.CHATHAND_MONITOR_AGENTS.split(',').map((value) => value.trim()).filter(Boolean);
}
if (process.env.CHATHAND_MONITOR_SCRIPT) MONITOR.scriptPath = process.env.CHATHAND_MONITOR_SCRIPT;
if (MONITOR.enabled && (!fs.existsSync(MONITOR.scriptPath) || !fs.existsSync(MONITOR.launcherPath))) {
  MONITOR.enabled = false;
  MONITOR.disabledReason = 'MONITOR_SCRIPT_OR_LAUNCHER_MISSING';
}

const commandCache = new Map();

function commandFor(project, commandId) {
  if (!project.allowedCommands.has(commandId)) {
    throw new Error('COMMAND_NOT_ALLOWED_FOR_PROJECT');
  }
  const cacheKey = `${project.id}:${commandId}`;
  if (commandCache.has(cacheKey)) return commandCache.get(cacheKey);
  const base = policy.commands?.[commandId];
  if (!base) throw new Error(`COMMAND_UNKNOWN:${commandId}`);
  const definition = commandId === 'focused_tests' && project.testInterpreter
    ? { ...base, exePath: project.testInterpreter }
    : base;
  const instance = new CommandPolicy(definition, { allowedExeRoots: policy.allowedExeRoots || [] });
  commandCache.set(cacheKey, instance);
  return instance;
}

const jobs = new Map();
const JOBS_DIR = path.join(STATE_DIR, 'jobs');
const ARTIFACTS_DIR = path.join(STATE_DIR, 'artifacts');
fs.mkdirSync(JOBS_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true, mode: 0o700 });

function projectDir(root, projectId) {
  const dir = path.join(root, projectId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function jobsDirFor(projectId) { return projectDir(JOBS_DIR, projectId); }
function artifactsDirFor(projectId) { return projectDir(ARTIFACTS_DIR, projectId); }

const SERVER_INFO = { name: 'chathand-control-plane', version: '7.0.0' };
const ISOLATION_STATS = { count: 0, last: null };
function recordIsolationViolation(reason, detail = {}) {
  ISOLATION_STATS.count += 1;
  ISOLATION_STATS.last = { at: new Date().toISOString(), reason, ...detail };
  audit.record({ event: 'isolation.denied', reason, ...detail, result: 'denied' });
}
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
const TUNNEL_HEALTH_FILE = process.env.CHATHAND_TUNNEL_HEALTH_FILE
  || path.join(LOCAL_APPDATA, 'ChatHandTunnel', 'health.url');

// Child processes receive an explicit allowlist of environment variables.
// The tunnel runtime key and every other credential in this process are never
// inherited by git or pytest.
const CHILD_ENV_ALLOW = [
  'PATH', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL'
];

function buildChildEnv(extra = {}) {
  const env = { ...extra };
  for (const key of CHILD_ENV_ALLOW) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      }).on('error', () => {});
    } catch { /* process may already be gone */ }
    return;
  }
  // POSIX: the runner is spawned detached, but the agent is not a group leader,
  // so a negative-pid group kill may not apply. Try the group, then the pid.
  try { process.kill(-pid, 'SIGKILL'); } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}
const INSTRUCTIONS = [
  'Chat_Hand multi-project control plane. Every path is resolved inside the selected project profile; the default profile is EIMS.',
  'Read-only tools (workspace.inspect, workspace.read_file, workspace.search, workspace.diff, dwb_*_status, job tools, agent.list) run immediately.',
  'Write, execute and agent-launch tools return status=approval_required with an approval ID.',
  'An approval can only be granted locally on the host by a human running gateway/approve.mjs. Re-send the identical call with approval_id to execute once.',
  'Agent roles are enforced: read_only agents cannot write; writers must hold a single-writer lock for their exact file scope.',
  'After agent.run returns started, call jobs.wait (bounded, repeat if still_running) or jobs.get_result later, and include the final status and output in the answer. Call jobs.ack_result only after the user has actually seen the result. The server cannot push messages into the conversation.',
  'Never report a write or job as done unless the response reports status=applied or status=started/succeeded with a jobId, and never report a completed result without jobs.wait/jobs.get_result returning one.'
].join(' ');

// ---------------------------------------------------------------------------
// helpers

function projectFromArgs(args = {}) {
  const id = typeof args.project === 'string' && args.project ? args.project : DEFAULT_PROJECT;
  return selectProject(PROJECTS, id);
}

function relativeOf(project, realPath) {
  return relativeTo(project, realPath);
}

function isDeniedRelative(project, relative) {
  return projectDenied(project, relative);
}

function resolveUserPath(project, input) {
  const resolved = resolveInside(project.workspace, input);
  if (!resolved.ok) return resolved;
  if (isDeniedRelative(project, resolved.relative.replace(/\\/g, '/'))) {
    return { ok: false, reason: 'PATH_DENIED_BY_POLICY' };
  }
  return resolved;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function walkFiles(startReal, onFile, maxFiles) {
  const stack = [startReal];
  let files = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (entry.isSymbolicLink()) continue; // never traverse reparse points while scanning
        stack.push(full);
      } else if (entry.isFile()) {
        files += 1;
        if (files > maxFiles) return files;
        onFile(full);
      }
    }
  }
  return files;
}

function textResult(payload, { readOnly = true } = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: false,
    _readOnly: readOnly
  };
}

function errorResult(code, detail) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ status: 'denied', code, detail }, null, 2) }],
    structuredContent: { status: 'denied', code, detail },
    isError: true
  };
}

function requireApproval(ctx, { tool, args, operation, target, summary, preview, context = null }) {
  const enrichedContext = {
    project: context?.project ?? args?.project ?? DEFAULT_PROJECT,
    sessionId: sessionOf(ctx),
    agentId: context?.agentId ?? args?.agentId ?? null,
    role: context?.role ?? args?.role ?? null,
    branch: context?.branch ?? null,
    head: context?.head ?? null,
    requestedScope: context?.requestedScope ?? null,
    whyApprovalRequired: context?.whyApprovalRequired || 'Operation is not classified as enforceably confined read-only and requires explicit human authorization.',
    trustGrant: context?.trustGrant || { applicable: false, status: 'not_applicable', reason: 'Trust Grants apply only to scoped writer agent.run operations.' }
  };
  const request = approvals.request({ tool, args, operation, target, summary, preview, context: enrichedContext });
  const revokeAction = `node "${path.join(HERE, 'approve.mjs')}" ${request.id} --revoke`;
  audit.record({
    event: 'approval.requested',
    tool,
    sessionId: ctx.sessionId,
    requestId: ctx.requestId,
    approvalId: request.id,
    projectId: enrichedContext.project,
    operation,
    target,
    whyApprovalRequired: enrichedContext.whyApprovalRequired,
    expiresAt: request.expiresAt,
    ttlSeconds: request.ttlSeconds,
    result: 'pending_local_human_approval'
  });
  return textResult({
    status: 'approval_required',
    approvalId: request.id,
    expiresAt: request.expiresAt,
    operation,
    target,
    summary,
    payloadHash: request.payloadHash,
    context: enrichedContext,
    localAction: `node "${path.join(HERE, 'approve.mjs')}" ${request.id} --approve`,
    revokeAction,
    note: 'A human must run the local approval command on the host. Chat confirmation alone is not authorization.'
  }, { readOnly: false });
}

function consumeApproval(ctx, approvalId, hash, target = null) {
  const decision = approvals.consume(approvalId, hash, { target });
  audit.record({
    event: 'approval.decision',
    tool: ctx.tool,
    sessionId: ctx.sessionId,
    requestId: ctx.requestId,
    approvalId,
    decision: decision.ok ? 'consumed' : decision.reason,
    result: decision.ok ? 'executed' : 'blocked'
  });
  return decision;
}

// ---------------------------------------------------------------------------
// ALAP policy decision point

function gitIdentity(project) {
  try {
    const probe = spawnSync('git', ['-C', project.workspace, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
    });
    const head = spawnSync('git', ['-C', project.workspace, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
    });
    if (probe.status !== 0 || head.status !== 0) return null;
    return {
      workspaceRealPath: project.workspace,
      branch: String(probe.stdout || '').trim() || null,
      head: String(head.stdout || '').trim() || null
    };
  } catch {
    return null;
  }
}

function authorizeGated({ ctx, operation, facts, leaseId = null }) {
  const modeInfo = currentAutoApproveMode();
  let lease = null;
  let leaseError = null;
  if (leaseId) {
    const verified = LEASES.verify(leaseId, { policyVersion: policy.version });
    if (verified.ok) lease = verified.lease;
    else leaseError = verified.reason;
  }
  const decision = evaluatePolicy({
    mode: modeInfo.mode,
    policyVersion: policy.version,
    operation,
    facts,
    lease,
    leaseError
  });
  const decisionId = randomUUID();
  audit.record({
    event: 'policy.decision',
    decisionId,
    tool: ctx.tool,
    operation,
    projectId: facts.project?.id || null,
    agentId: facts.agentId || null,
    role: facts.role || null,
    leaseId: leaseId || null,
    policyVersion: policy.version,
    mode: modeInfo.mode,
    modeReason: modeInfo.reason,
    decision: decision.decision,
    reasonCode: decision.reasonCode,
    planHash: decision.detail?.planHash || facts.planHash || null,
    paths: Array.isArray(facts.patches) ? facts.patches.map((item) => item.relative).slice(0, 50) : undefined,
    sessionId: ctx.sessionId,
    result: decision.decision
  });
  return { ...decision, decisionId, mode: modeInfo.mode, lease };
}

// ---------------------------------------------------------------------------
// job runner

function startJob({ project, commandId, plan, testLabel, hostSessionId, authorization = null }) {
  const jobId = randomUUID();
  const artifactPath = path.join(artifactsDirFor(project.id), `${jobId}.log`);
  const jobFile = path.join(jobsDirFor(project.id), `${jobId}.json`);
  const record = {
    jobId,
    projectId: project.id,
    kind: 'command',
    commandId,
    testLabel,
    hostSessionId: hostSessionId || 'local-session',
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    timedOut: false,
    pid: null,
    artifact: artifactPath,
    stdoutBytes: 0,
    stderrBytes: 0,
    truncated: false,
    authorization: authorization || null
  };
  jobs.set(jobId, record);
  fs.writeFileSync(jobFile, JSON.stringify(record, null, 2), 'utf8');

  const stream = fs.createWriteStream(artifactPath, { flags: 'w', mode: 0o600 });
  const child = spawn(plan.command, plan.args, {
    cwd: project.workspace,
    shell: false,
    windowsHide: true,
    env: buildChildEnv({ PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  record.pid = child.pid;
  const append = (chunk, channel) => {
    if (record.truncated) return;
    const remaining = LIMITS.maxArtifactBytes - (record.stdoutBytes + record.stderrBytes);
    const slice = remaining > 0 ? chunk.subarray(0, remaining) : Buffer.alloc(0);
    if (slice.length > 0) stream.write(slice);
    if (channel === 'out') record.stdoutBytes += slice.length;
    else record.stderrBytes += slice.length;
    if (slice.length < chunk.length) record.truncated = true;
  };
  child.stdout.on('data', (chunk) => append(chunk, 'out'));
  child.stderr.on('data', (chunk) => append(chunk, 'err'));

  const timer = setTimeout(() => {
    record.timedOut = true;
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }, Math.min(plan.timeoutMs, LIMITS.maxJobSeconds * 1000));

  const finish = (code, signal, error) => {
    clearTimeout(timer);
    stream.end();
    record.status = record.timedOut ? 'timed_out' : (code === 0 ? 'passed' : 'failed');
    record.exitCode = code;
    record.signal = signal || null;
    record.finishedAt = new Date().toISOString();
    record.error = error ? String(error.message || error).slice(0, 500) : null;
    record.durationMs = new Date(record.finishedAt) - new Date(record.startedAt);
    jobs.set(jobId, record);
    fs.writeFileSync(jobFile, JSON.stringify(record, null, 2), 'utf8');
    audit.record({
      event: 'job.finished',
      jobId,
      projectId: project.id,
      commandId,
      status: record.status,
      exitCode: record.exitCode,
      durationMs: record.durationMs,
      artifact: path.relative(STATE_DIR, artifactPath)
    });
  };

  child.on('error', (error) => finish(null, null, error));
  child.on('close', (code, signal) => finish(code, signal, null));

  audit.record({
    event: 'job.started',
    jobId,
    projectId: project.id,
    commandId,
    testLabel,
    pid: child.pid,
    artifact: path.relative(STATE_DIR, artifactPath)
  });
  return record;
}

function sessionOf(ctx) {
  const raw = ctx && ctx.sessionId ? String(ctx.sessionId) : '';
  const value = raw.slice(0, 200);
  // The host value is opaque correlation metadata, not an authenticated identity.
  // When the host omits it, fall back to an id unique to this server instance so
  // two different callers are not silently merged into one pretend session.
  return value || `local:${INSTANCE_ID}`;
}

function sessionSourceOf(ctx) {
  return ctx && ctx.sessionId ? 'host' : 'local-fallback';
}

function sameSession(job, ctx) {
  return (job.hostSessionId || 'local-session') === sessionOf(ctx);
}

function releaseWriterLock(job) {
  if (job.role !== 'writer') return;
  try { LOCKS.release(job.projectId, job.jobId); } catch { /* lock release must never mask completion */ }
}

/**
 * Spawn the detached runner. The prompt travels on the runner's stdin and is
 * never written to disk; the runner owns agent stdout/stderr by file descriptor,
 * so this process can exit without affecting a running agent.
 */
function spawnAgentJob({
  jobId, project, agentId, taskId, taskTitle, prompt, cwd, role, scope, approvalId, trustGrantId = null, authorization = 'approval', plan, timeoutMs, ctx,
  manifest: preparedManifest = null
}) {
  const artifactDir = STORE.artifactDir(project.id, jobId);
  const stdoutPath = path.join(artifactDir, 'stdout.log');
  const stderrPath = path.join(artifactDir, 'stderr.log');
  const runToken = `${randomUUID()}${randomUUID()}`.replace(/-/g, '');
  // A grant id is bearer authority. Only a non-reversible reference is exposed
  // in the job record, job.json and job summaries; the full id stays in audit.
  const trustGrantRef = trustGrantId ? grantReference(trustGrantId) : null;

  // Read-only display metadata for the EIMS monitor. Never includes the prompt,
  // command line, environment or tokens.
  try {
    fs.writeFileSync(path.join(artifactDir, 'job.json'), JSON.stringify({
      jobId,
      projectId: project.id,
      taskId,
      taskTitle: taskTitle || null,
      agentId,
      agentDisplayName: AGENTS[agentId]?.displayName || agentId,
      role,
      cwd: path.relative(project.workspace, cwd).replace(/\\/g, '/') || '.',
      authorization,
      trustGrantRef,
      startedAt: new Date().toISOString()
    }, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    audit.record({ event: 'job.metadata_failed', jobId, projectId: project.id, error: String(error.message || error).slice(0, 200) });
  }

  const record = {
    jobId,
    projectId: project.id,
    kind: 'agent',
    agentId,
    taskId,
    taskTitle: taskTitle || null,
    role,
    scope,
    cwd,
    promptHash: sha256(Buffer.from(prompt, 'utf8')),
    approvalId,
    trustGrantRef,
    authorization,
    hostSessionId: sessionOf(ctx),
    sessionSource: sessionSourceOf(ctx),
    originRequestId: (ctx && ctx.requestId) || null,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    timedOut: false,
    cancelled: false,
    cancelRequestedAt: null,
    pid: null,
    runnerPid: null,
    // The token itself stays in the runner's stdin spec; the record keeps only
    // its hash so a forged exit document cannot pass the identity check.
    runTokenHash: sha256(Buffer.from(runToken, 'utf8')),
    artifactDir,
    artifact: stdoutPath,
    stdoutPath,
    stderrPath,
    stdoutBytes: 0,
    stderrBytes: 0,
    truncated: false,
    scopeViolation: null,
    finalizedAt: null,
    monitorInstanceId: INSTANCE_ID
  };

  let manifest = preparedManifest;
  if (!manifest) {
    try {
      manifest = snapshotWorkspace(project, { skipDirs: SNAPSHOT_SKIP_DIRS });
    } catch (error) {
      if (role === 'writer') {
        try { LOCKS.release(project.id, jobId); } catch { /* noop */ }
      }
      audit.record({
        event: 'agent.snapshot_failed',
        jobId,
        projectId: project.id,
        agentId,
        error: String(error.message || error).slice(0, 300),
        result: 'refused'
      });
      throw new Error(`SNAPSHOT_FAILED:${error.message}`);
    }
  }
  STORE.saveManifest(jobId, project.id, manifest);
  STORE.create(record);

  const spec = {
    jobId,
    projectId: project.id,
    runToken,
    dir: artifactDir,
    command: plan.command,
    args: plan.args,
    cwd,
    env: buildChildEnv({ PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' }),
    timeoutMs,
    maxBytes: LIMITS.maxArtifactBytes,
    stdoutPath,
    stderrPath
  };

  let child;
  try {
    child = spawn(process.execPath, [AGENT_RUNNER], {
      detached: true,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: buildChildEnv({ PYTHONDONTWRITEBYTECODE: '1' })
    });
    child.stdin.end(JSON.stringify(spec));
    child.unref();
  } catch (error) {
    STORE.update(jobId, project.id, {
      status: 'failed',
      error: `RUNNER_START_FAILED:${String(error.message || error).slice(0, 200)}`,
      finishedAt: new Date().toISOString()
    });
    if (role === 'writer') {
      try { LOCKS.release(project.id, jobId); } catch { /* noop */ }
    }
    audit.record({ event: 'agent.start_failed', jobId, projectId: project.id, agentId, error: 'RUNNER_START_FAILED' });
    throw error;
  }

  STORE.update(jobId, project.id, { runnerPid: child.pid, pid: child.pid });
  if (role === 'writer') LOCKS.updatePid(project.id, jobId, child.pid);

  audit.record({
    event: 'agent.started',
    jobId,
    projectId: project.id,
    agentId,
    taskId,
    role,
    scope,
    cwd: path.relative(project.workspace, cwd).replace(/\\/g, '/') || '.',
    approvalId,
    trustGrantId,
    authMode: authorization,
    pid: child.pid,
    runnerPid: child.pid,
    monitorInstanceId: INSTANCE_ID,
    artifact: path.relative(STATE_DIR, artifactDir)
  });

  // Trigger C. Fire-and-forget: monitor startup must never delay or fail a job.
  agentMonitor.onJobRunning({ ...record, status: 'running', runnerPid: child.pid, pid: child.pid })
    .catch((error) => audit.record({ event: 'monitor.launch_failed', jobId, error: String(error.message || error).slice(0, 200) }));

  return { ...record, runnerPid: child.pid, pid: child.pid };
}

/**
 * Finalize one agent job from runner exit metadata. Idempotent: the caller holds
 * the finalize lock and `finalizedAt` is the durable guard.
 */
function exitMatches(job, exit) {
  if (!exit || !job) return false;
  if (exit.jobId !== job.jobId || exit.projectId !== job.projectId) return false;
  if (!job.runTokenHash) return false;
  // The raw run token exists only in the runner's stdin spec. Both the job
  // record and the exit document carry the hash, so a file dropped into the
  // artifact directory cannot forge a completion without knowing the token.
  if (exit.runTokenHash) return exit.runTokenHash === job.runTokenHash;
  if (exit.runToken) return sha256(Buffer.from(String(exit.runToken), 'utf8')) === job.runTokenHash;
  return false;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Finalize while holding the per-job finalize lock. Caller owns the lock. */
async function finalizeLocked(job, exit, { reconcile = false } = {}) {
  const project = PROJECTS.get(job.projectId);
  if (!project) return null;

  let current = STORE.get(job.jobId, job.projectId) || job;
  if (current.finalizedAt && !reconcile) return null;
  if (!reconcile && !ACTIVE_STATUSES.has(current.status)) return null;
  if (!reconcile && current.status === 'running') {
    const moved = STORE.transition(job.jobId, job.projectId, 'collecting');
    if (moved.ok) current = moved.record;
    else current = STORE.get(job.jobId, job.projectId) || current;
  }

  const finishedAt = new Date().toISOString();
  const startedAtMs = new Date(current.startedAt || finishedAt).getTime();
  const durationMs = Math.max(0, new Date(finishedAt).getTime() - startedAtMs);

  let status = 'completed';
  let error = current.error || null;
  let scopeViolation = null;

  if (!exit) {
    status = 'interrupted';
    error = error || 'RUNNER_LOST';
  } else if (exit.timedOut || exit.status === 'timed_out') {
    status = 'timed_out';
  } else if (current.cancelled || current.cancelRequestedAt || exit.status === 'cancelled') {
    status = 'cancelled';
  } else if (exit.killReason === 'TRUNCATED' || exit.error || exit.status === 'failed') {
    status = 'failed';
    error = error || (exit.killReason === 'TRUNCATED' ? 'TRUNCATED' : 'RUNNER_REPORTED_FAILURE');
  } else if (exit.exitCode === 0) {
    status = 'completed';
  } else {
    status = 'failed';
    error = error || `EXIT_CODE_${exit.exitCode === null ? 'NULL' : exit.exitCode}`;
  }

  // Scope verification: detection only, fails closed. A missing or unreadable
  // manifest can never be treated as "no change".
  try {
    const before = STORE.loadManifest(job.jobId, job.projectId);
    if (!before) {
      if (status === 'completed') status = 'failed';
      error = error || 'SCOPE_MANIFEST_MISSING';
    } else {
      const after = snapshotWorkspace(project, { skipDirs: SNAPSHOT_SKIP_DIRS });
      after.root = project.workspace;
      const diff = diffManifest(before, after);
      // Grant scope is not enough: every changed path under it is re-checked
      // against the hard-deny segments. A nested .git/.github/.claude, agent
      // instruction/config file or control file fails the job even when the
      // top-level scope string was ordinary code.
      const hardDenied = current.authorization === 'trust_grant'
        ? diff.changed.filter((rel) => isGrantHardDenied(rel, { workspaceRealPath: project.workspace }))
        : [];
      const hardDeniedSet = new Set(hardDenied);
      const outside = diff.changed.filter((rel) => current.role === 'read_only'
        || hardDeniedSet.has(rel)
        || !isInScope(rel, current.scope));
      if (outside.length > 0) {
        scopeViolation = outside.slice(0, 50);
        status = 'failed';
        error = error || `SCOPE_VIOLATION:${outside.length}`;
        audit.record({
          event: 'agent.scope_violation',
          jobId: job.jobId,
          projectId: job.projectId,
          agentId: current.agentId,
          role: current.role,
          scope: current.scope,
          outside: outside.slice(0, 50),
          hardDenied: hardDenied.slice(0, 50)
        });
      }
    }
  } catch (verifyError) {
    status = 'failed';
    error = 'SCOPE_CHECK_FAILED';
    audit.record({
      event: 'agent.scope_check_failed',
      jobId: job.jobId,
      projectId: job.projectId,
      agentId: current.agentId,
      role: current.role,
      error: String(verifyError.message || verifyError).slice(0, 200),
      result: 'failed'
    });
  }

  const artifacts = STORE.inspectArtifacts(job.jobId, job.projectId, {
    maxBytes: LIMITS.maxArtifactBytes,
    runnerTruncated: Boolean(exit && exit.truncated)
  });
  if (artifacts.sensitive) {
    if (status === 'completed') status = 'failed';
    error = error ? `${error};SENSITIVE_OUTPUT_DETECTED` : 'SENSITIVE_OUTPUT_DETECTED';
    audit.record({
      event: 'agent.sensitive_output',
      jobId: job.jobId,
      projectId: job.projectId,
      agentId: current.agentId,
      role: current.role,
      result: 'failed'
    });
  }

  const patch = {
    finishedAt,
    durationMs,
    exitCode: exit ? (Number.isInteger(exit.exitCode) ? exit.exitCode : null) : null,
    signal: exit ? exit.signal || null : null,
    timedOut: Boolean(exit && exit.timedOut),
    truncated: artifacts.truncated,
    stdoutBytes: artifacts.streams.stdout ? artifacts.streams.stdout.bytes : 0,
    stderrBytes: artifacts.streams.stderr ? artifacts.streams.stderr.bytes : 0,
    sensitiveOutput: artifacts.sensitive,
    scopeViolation,
    scopeCheckError: null,
    error,
    finalizedAt: finishedAt,
    killReason: exit ? exit.killReason || null : null,
    monitorInstanceId: INSTANCE_ID
  };

  let finalized;
  if (reconcile) {
    finalized = STORE.update(job.jobId, job.projectId, { ...patch, status, reconciledAt: finishedAt });
    audit.record({
      event: 'job.reconciled',
      jobId: job.jobId,
      projectId: job.projectId,
      previousStatus: current.status,
      status,
      exitCode: patch.exitCode
    });
  } else {
    const transition = STORE.transition(job.jobId, job.projectId, status, patch);
    finalized = transition.record || STORE.get(job.jobId, job.projectId);
  }
  if (!finalized) return null;

  releaseWriterLock(finalized);
  jobs.delete(job.jobId);
  exitRejectLog.delete(job.jobId);

  const result = STORE.buildResult(finalized, artifacts);
  STORE.writeResult(job.projectId, job.jobId, result);
  STORE.update(job.jobId, job.projectId, {
    result: {
      state: 'available',
      resultId: result.resultId,
      availableAt: new Date().toISOString(),
      retrievedAt: null,
      acknowledgedAt: null
    }
  });

  audit.record({
    event: 'agent.finished',
    jobId: job.jobId,
    projectId: job.projectId,
    agentId: finalized.agentId,
    taskId: finalized.taskId,
    role: finalized.role,
    status: finalized.status,
    exitCode: finalized.exitCode,
    durationMs: finalized.durationMs,
    scopeViolation: finalized.scopeViolation,
    sensitiveOutput: finalized.sensitiveOutput || false,
    truncated: finalized.truncated,
    artifact: path.relative(STATE_DIR, finalized.artifactDir || '')
  });
  audit.record({
    event: 'job.finalized',
    jobId: job.jobId,
    projectId: job.projectId,
    status: finalized.status,
    stdoutSha256: result.artifacts.stdout ? result.artifacts.stdout.sha256 : null,
    stderrSha256: result.artifacts.stderr ? result.artifacts.stderr.sha256 : null,
    resultId: result.resultId
  });
  agentMonitor.onJobTerminal(job.jobId);
  return finalized;
}

/**
 * Finalize one agent job from runner exit metadata.
 *
 * The exit document must be addressed to this job and carry the run token, so a
 * file dropped into the artifact directory by anything else is ignored rather
 * than trusted.
 */
const exitRejectLog = new Map();

async function finalizeAgentJob(job, exit) {
  if (!exitMatches(job, exit)) {
    // A forged or foreign exit document can sit in the directory forever, so
    // audit it at most once a minute instead of once per monitor tick.
    const last = exitRejectLog.get(job.jobId) || 0;
    if (Date.now() - last > 60000) {
      exitRejectLog.set(job.jobId, Date.now());
      audit.record({
        event: 'job.exit_rejected',
        jobId: job.jobId,
        projectId: job.projectId,
        reason: exit ? 'EXIT_IDENTITY_MISMATCH' : 'EXIT_MISSING'
      });
    }
    return null;
  }
  if (!STORE.beginFinalize(job.jobId, job.projectId).ok) return null;
  try {
    return await finalizeLocked(job, exit);
  } finally {
    STORE.endFinalize(job.jobId, job.projectId);
  }
}

/**
 * Interrupt a job whose runner is gone. Never reports success.
 *
 * Safety ordering: re-check for a late exit document, then prove the process is
 * dead (killing it if it still exists), and only then release the writer lock.
 * If the process survives the kill attempt the interruption is deferred to the
 * next tick instead of releasing a lock a live agent still needs.
 */
const MAX_INTERRUPT_DEFERRALS = 3;
const PROCESS_START_TTL_MS = 60000;
const PROCESS_START_CACHE = new Map();

/**
 * Windows process creation time. Used only on the interruption path, to prove a
 * recorded pid still belongs to this job before anything is killed: a recycled
 * pid must never be terminated.
 *
 * A failed probe is not cached: caching "unknown" would make that pid
 * unverifiable for the life of the process, and an unverifiable live pid is
 * treated as gone.
 */
function processStartTimeMs(pid) {
  if (process.platform !== 'win32') return null;
  const cached = PROCESS_START_CACHE.get(pid);
  if (cached && Date.now() - cached.at < PROCESS_START_TTL_MS) return cached.value;
  let value = null;
  try {
    const probe = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`
    ], { encoding: 'utf8', timeout: 2500, windowsHide: true });
    const parsed = Date.parse((probe.stdout || '').trim());
    if (Number.isFinite(parsed)) value = parsed;
  } catch { value = null; }
  if (Number.isFinite(value)) {
    if (PROCESS_START_CACHE.size > 200) PROCESS_START_CACHE.clear();
    PROCESS_START_CACHE.set(pid, { at: Date.now(), value });
  } else {
    PROCESS_START_CACHE.delete(pid);
  }
  return Number.isFinite(value) ? value : null;
}

function sameProcess(pid, startedMs) {
  const startMs = processStartTimeMs(pid);
  if (!Number.isFinite(startMs)) return false;
  // The runner is created at or just after the job record. A process that began
  // much earlier or much later is not this job's runner.
  return startMs >= startedMs - 120000 && startMs <= startedMs + 600000;
}

/**
 * Reconcile an already-interrupted job with a late, identity-matching exit
 * document. This path never kills anything: it exists only to correct a verdict,
 * so it is safe to retry on a timer.
 */
async function reconcileInterruptedJob(job) {
  const exit = STORE.readExit(job.jobId, job.projectId);
  if (!exit || !exitMatches(job, exit)) return false;
  if (!STORE.beginFinalize(job.jobId, job.projectId).ok) return false;
  try {
    const current = STORE.get(job.jobId, job.projectId) || job;
    if (current.status !== 'interrupted' || !current.finalizedAt) return false;
    await finalizeLocked(current, exit, { reconcile: true });
    return true;
  } finally {
    STORE.endFinalize(job.jobId, job.projectId);
  }
}

/**
 * Interrupt a job whose runner is gone. Never reports success.
 *
 * Safety ordering: re-check for a late exit document, prove which pids still
 * belong to this job, give a verified-live runner three ticks to prove it is
 * healthy (covers machine sleep/resume), and only then kill it. The writer lock
 * is released last. An unverified pid is treated as gone and is never killed.
 */
async function interruptAgentJob(job, reason) {
  if (!STORE.beginFinalize(job.jobId, job.projectId).ok) return false;
  try {
    const current = STORE.get(job.jobId, job.projectId) || job;
    if (!ACTIVE_STATUSES.has(current.status)) return false;

    const lateExit = STORE.readExit(job.jobId, job.projectId);
    if (lateExit && exitMatches(current, lateExit)) {
      await finalizeLocked(current, lateExit);
      return true;
    }

    const runner = STORE.readRunner(job.jobId, job.projectId);
    const pids = [...new Set([runner && runner.agentPid, current.runnerPid].filter((pid) => Number.isInteger(pid) && pid > 0))];
    const startedMs = new Date(current.startedAt || current.createdAt || 0).getTime();
    const ours = pids.filter((pid) => STORE.pidAlive(pid) && sameProcess(pid, startedMs));

    if (ours.length > 0) {
      const deferrals = Number(current.interruptDeferrals) || 0;
      if (deferrals < MAX_INTERRUPT_DEFERRALS) {
        STORE.update(job.jobId, job.projectId, { interruptDeferrals: deferrals + 1 });
        audit.record({
          event: 'job.interrupt_deferred',
          jobId: job.jobId,
          projectId: job.projectId,
          reason: 'RUNNER_ALIVE_VERIFIED',
          deferrals: deferrals + 1
        });
        return false;
      }
      // Agent first, runner last, so the runner can still record the exit.
      for (const pid of ours) killTree(pid);
      await delay(1200);
      const afterKill = STORE.readExit(job.jobId, job.projectId);
      if (afterKill && exitMatches(current, afterKill)) {
        await finalizeLocked(current, afterKill);
        return true;
      }
      if (ours.some((pid) => STORE.pidAlive(pid))) {
        audit.record({
          event: 'job.interrupt_deferred',
          jobId: job.jobId,
          projectId: job.projectId,
          reason: 'PROCESS_SURVIVED_KILL'
        });
        return false;
      }
    }

    const finishedAt = new Date().toISOString();
    const artifacts = STORE.inspectArtifacts(job.jobId, job.projectId, { maxBytes: LIMITS.maxArtifactBytes });
    const interruptError = artifacts.sensitive
      ? `${current.error || reason};SENSITIVE_OUTPUT_DETECTED`
      : (current.error || reason);

    const transition = STORE.transition(job.jobId, job.projectId, 'interrupted', {
      finishedAt,
      durationMs: Math.max(0, new Date(finishedAt).getTime() - new Date(current.startedAt || finishedAt).getTime()),
      error: interruptError,
      sensitiveOutput: artifacts.sensitive,
      truncated: artifacts.truncated,
      stdoutBytes: artifacts.streams.stdout ? artifacts.streams.stdout.bytes : 0,
      stderrBytes: artifacts.streams.stderr ? artifacts.streams.stderr.bytes : 0,
      finalizedAt: finishedAt,
      monitorInstanceId: INSTANCE_ID
    });
    const finalized = transition.record;
    if (!finalized) return false;

    releaseWriterLock(finalized);
    jobs.delete(job.jobId);

    const result = STORE.buildResult(finalized, artifacts);
    STORE.writeResult(job.projectId, job.jobId, result);
    STORE.update(job.jobId, job.projectId, {
      result: {
        state: 'available',
        resultId: result.resultId,
        availableAt: new Date().toISOString(),
        retrievedAt: null,
        acknowledgedAt: null
      }
    });

    audit.record({
      event: 'job.interrupted',
      jobId: job.jobId,
      projectId: job.projectId,
      agentId: finalized.agentId,
      reason,
      sensitiveOutput: artifacts.sensitive,
      stdoutBytes: artifacts.streams.stdout ? artifacts.streams.stdout.bytes : 0,
      result: 'interrupted'
    });
    agentMonitor.onJobTerminal(job.jobId);
    return true;
  } finally {
    STORE.endFinalize(job.jobId, job.projectId);
  }
}

function adoptJobsOnStartup() {
  const adopted = [];
  for (const job of STORE.list([...PROJECTS.keys()])) {
    if (job.kind !== 'agent' || !ACTIVE_STATUSES.has(job.status)) continue;
    const info = {
      jobId: job.jobId,
      projectId: job.projectId,
      status: job.status,
      runnerPid: job.runnerPid || null,
      heartbeatAgeMs: Number.isFinite(STORE.heartbeatAgeMs(job.jobId, job.projectId))
        ? Math.round(STORE.heartbeatAgeMs(job.jobId, job.projectId))
        : null
    };
    adopted.push(info);
    audit.record({ event: 'job.adopted', ...info, monitorInstanceId: INSTANCE_ID });
  }
  return adopted;
}

function loadJob(jobId, projectId = null) {
  if (jobs.has(jobId)) return jobs.get(jobId);
  if (!/^[a-f0-9-]{36}$/.test(String(jobId || ''))) return null;
  const candidates = projectId
    ? [jobsDirFor(projectId)]
    : [JOBS_DIR, ...PROJECTS.keys()].map((entry) => (entry === JOBS_DIR ? entry : path.join(JOBS_DIR, entry)));
  for (const dir of candidates) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, `${jobId}.json`), 'utf8'));
    } catch { /* next */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// tools

const TOOLS = [
  {
    name: 'dwb_broker_status',
    description: 'Use this to check whether the Chat_Hand EIMS MCP control plane is ready, which workspace is bound, whether a tunnel id is configured, and how many approvals/jobs exist. Read-only. Returns no secrets.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'dwb_session_status',
    description: 'Use this to check the current MCP session binding: session id, workspace root, approval policy TTL, and the exact tool surface exposed to this caller. Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'workspace.inspect',
    description: 'Use this to list files and folders inside the EIMS workspace before reading or editing. Paths outside the workspace are rejected. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path. Default "."' },
        depth: { type: 'integer', minimum: 1, maximum: 4, description: 'Directory depth, default 2' }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'workspace.read_file',
    description: 'Use this to read one UTF-8 text file inside the EIMS workspace. Secret files (.env, keys, credentials) are denied. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        maxBytes: { type: 'integer', minimum: 1, maximum: 262144 }
      },
      required: ['path'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'workspace.search',
    description: 'Use this to search text inside the EIMS workspace (literal substring by default). Returns file, line number and a short preview. Skips binaries, secrets, and build directories. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to find' },
        path: { type: 'string', description: 'Workspace-relative directory to search. Default "."' },
        regex: { type: 'boolean', description: 'Treat query as a JavaScript regular expression (max 200 chars)' },
        maxResults: { type: 'integer', minimum: 1, maximum: 100 }
      },
      required: ['query'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'workspace.diff',
    description: 'Use this to see the current uncommitted changes in the EIMS workspace (git status and diff stat). Read-only; never commits, resets or checks out.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'workspace.job_status',
    description: 'Use this to poll a test/command job started by workspace.run_tests or workspace.run_command. Returns status, exit code, duration and artifact path. Same-session only; cross-session status requires a local approval.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        project: { type: 'string', description: 'Project profile id. Default eims.' },
        cross_session: { type: 'boolean', description: 'Read a job owned by another session; requires approval_id' },
        approval_id: { type: 'string' }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'workspace.get_artifact',
    description: 'Use this to read the captured output log of a finished or running job. Read-only, size-capped.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        offsetBytes: { type: 'integer', minimum: 0 }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'workspace.apply_patch',
    description: 'Use this to propose an exact text replacement in one or more EIMS files. Requires sha256 precondition and a unique oldText match. Without authorization the call returns status=approval_required; a human must approve locally, then the identical call with approval_id applies once. With an active local ALAP lease, lease_id authorizes a scoped write without a per-call approval. Write action.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'One-line description of the intended change' },
        patches: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              expectedSha256: { type: 'string', description: 'sha256 of the current file content' },
              oldText: { type: 'string', description: 'Exact text that must occur exactly once' },
              newText: { type: 'string' }
            },
            required: ['path', 'expectedSha256', 'oldText', 'newText'],
            additionalProperties: false
          }
        },
        approval_id: { type: 'string', description: 'Approval id returned by the first call' },
        lease_id: { type: 'string', description: 'Local ALAP lease id for a scoped gateway-mediated write' }
      },
      required: ['summary', 'patches'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'workspace.run_tests',
    description: 'Use this to run the allowlisted pytest command on a path under tests/ or sandbox/. Returns an approval request first; after local approval the identical call with approval_id starts a job and returns a jobId. Execute action.',
    inputSchema: {
      type: 'object',
      properties: {
        testPath: { type: 'string', description: 'Workspace-relative test file or directory under tests/ or sandbox/' },
        keyword: { type: 'string', description: 'Optional pytest -k expression (letters, digits, spaces, _ - . [ ])' },
        approval_id: { type: 'string' }
      },
      required: ['testPath'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'workspace.run_command',
    description: 'Use this only for the named allowlisted commands (git_status, git_diff_stat). No shell, no free-form command string, no network. Returns an approval request first; after local approval the identical call with approval_id runs once. Execute action.',
    inputSchema: {
      type: 'object',
      properties: {
        commandId: { type: 'string', enum: ['git_status', 'git_diff_stat'] },
        args: { type: 'array', items: { type: 'string' }, maxItems: 0, description: 'Reserved; extra arguments are rejected by policy' },
        approval_id: { type: 'string' }
      },
      required: ['commandId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'agent.list',
    description: 'Use this to see the approved agent registry (Claude Code, OpenCode, Codex, ...), each agent mode, and live availability (executable + version probe). Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'agent.run',
    description: 'Use this to launch one approved agent on one task inside a project profile. Every launch returns approval_required first unless a local human-created Trust Grant covers the exact project/branch/HEAD/agent/role/scope/agent-definition/routing; a human must approve locally, then the identical call with approval_id starts the job. Writers must declare a non-empty file scope and hold the single-writer lock. Read-only agents cannot declare scope, and read_only grants are disabled. After status=started, call jobs.wait (repeat while still_running) or jobs.get_result later before answering; the server cannot push the result into the chat. Execute action.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Approved agent id from agent.list' },
        taskId: { type: 'string', description: 'Optional caller task label; generated when omitted' },
        taskTitle: { type: 'string', description: 'Optional human-readable task title (max 120 chars) shown in results and the monitor. Never include secrets.' },
        prompt: { type: 'string', description: 'Explicit task prompt (max 20000 chars)' },
        cwd: { type: 'string', description: 'Workspace-relative working directory. Default "."' },
        role: { type: 'string', enum: ['read_only', 'writer'] },
        scope: {
          type: 'array',
          items: { type: 'string' },
          description: 'Writer file-group scope (files or directories, workspace-relative). Required for writer; must be empty for read_only.'
        },
        timeoutSec: { type: 'integer', minimum: 10, maximum: 900 },
        project: { type: 'string', description: 'Project profile id. Default eims.' },
        trust_grant_id: { type: 'string', description: 'Local one-time Trust Grant id (writer roles only; read_only grants are disabled). Mutually exclusive with approval_id. Never echo this id in chat or logs: it is bearer authority. Only operations fully inside the grant are allowed.' },
        approval_id: { type: 'string' }
      },
      required: ['agentId', 'prompt', 'role'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'agent.cancel',
    description: 'Use this to cancel a running agent job owned by the same project. Terminates the process tree, releases the writer lock, and records a cancellation audit event. Same-session cancellation requires no approval; cross-session cancellation requires a local approval because it is a destructive action against another session.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        project: { type: 'string', description: 'Project profile id. Default eims.' },
        cross_session: { type: 'boolean', description: 'Cancel a job owned by another session; requires approval_id' },
        approval_id: { type: 'string' }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'jobs.list',
    description: 'Use this to see agent/test jobs for this session (default) or the whole project (scope=project). Returns task title, status, delivery state and result id. Filter with resultState or unacknowledged=true to find results that still need to be shown to the user. Read-only. Prefer this over polling workspace.job_status.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project profile id. Default eims.' },
        scope: { type: 'string', enum: ['session', 'project'], description: 'session (default) limits results to the originating session.' },
        status: { type: 'string', description: 'Exact status filter, e.g. running, completed, succeeded, failed, cancelled, timed_out, or result_available.' },
        agentId: { type: 'string', description: 'Exact agent filter, e.g. claude_code or opencode.' },
        resultState: { type: 'string', enum: ['available', 'retrieved', 'acknowledged'], description: 'Filter by result delivery state.' },
        unacknowledged: { type: 'boolean', description: 'Only terminal jobs whose result has not been acknowledged by the user.' },
        limit: { type: 'integer', minimum: 1, maximum: 50 }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'jobs.wait',
    description: 'Use this after agent.run to wait for that one job inside this tool call. Bounded and optional: default 30 s, hard maximum 40 s. Returns the result with artifact hashes when the job is terminal, or still_running with a retry hint. Never holds the request longer than the maximum. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        project: { type: 'string', description: 'Project profile id. Default eims.' },
        waitMs: { type: 'integer', minimum: 1000, maximum: 45000, description: 'Requested hold; clamped to the configured maximum (40 s).' },
        inlineBytes: { type: 'integer', minimum: 0, maximum: 262144, description: 'How much stdout to return inline. Default 8192.' },
        offsetBytes: { type: 'integer', minimum: 0 },
        stream: { type: 'string', enum: ['stdout', 'stderr', 'both'], description: 'Which stream to inline. Default stdout.' },
        cross_session: { type: 'boolean', description: 'Read a job owned by another session; requires approval_id.' },
        approval_id: { type: 'string' }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'jobs.get_result',
    description: 'Use this to fetch the recorded result of a finished job: execution status, exit code, stdout/stderr hashes and sizes, delivery metadata, and one chunk of a stream. Chunked: pass offsetBytes/maxBytes and verify with sha256/eof. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        project: { type: 'string', description: 'Project profile id. Default eims.' },
        stream: { type: 'string', enum: ['stdout', 'stderr', 'both'], description: 'Default stdout.' },
        offsetBytes: { type: 'integer', minimum: 0 },
        maxBytes: { type: 'integer', minimum: 0, maximum: 262144, description: 'Default 8192.' },
        cross_session: { type: 'boolean', description: 'Read a job owned by another session; requires approval_id.' },
        approval_id: { type: 'string' }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'jobs.ack_result',
    description: 'Use this only after the user has actually seen the result. Records user acknowledgement, which is separate from retrieval by the host. Idempotent. Delivery action only; it grants no execution authority.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        project: { type: 'string', description: 'Project profile id. Default eims.' },
        note: { type: 'string', description: 'Optional short note' },
        cross_session: { type: 'boolean' },
        approval_id: { type: 'string' }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }
];

const PROJECT_AWARE_TOOLS = new Set([
  'workspace.inspect', 'workspace.read_file', 'workspace.search', 'workspace.diff',
  'workspace.job_status', 'workspace.get_artifact', 'workspace.apply_patch',
  'workspace.run_tests', 'workspace.run_command',
  'agent.run', 'agent.cancel', 'jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result'
]);
for (const tool of TOOLS) {
  if (PROJECT_AWARE_TOOLS.has(tool.name) && tool.inputSchema?.properties) {
    tool.inputSchema.properties.project = { type: 'string', description: 'Project profile id. Default eims.' };
  }
}

const CATALOG = createToolCatalog(TOOLS, {
  dynamic: false,
  onAudit: (entry) => audit.record(entry)
});
const EXPECTED_CATALOG_HASH = computeCatalogHash(TOOLS);
const TOOL_NAMES = CATALOG.toolNames;

// ---------------------------------------------------------------------------
// tool implementations

async function readTunnelHealth() {
  const info = {
    healthFilePresent: false,
    ready: false,
    stale: false,
    agentTunnelIdEnvPresent: Boolean(process.env.CONTROL_PLANE_TUNNEL_ID || process.env.OPENAI_TUNNEL_ID),
    checkedAt: new Date().toISOString()
  };
  let base;
  try {
    const stat = fs.statSync(TUNNEL_HEALTH_FILE);
    info.healthFilePresent = true;
    info.healthFileAgeSeconds = Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 1000));
    base = fs.readFileSync(TUNNEL_HEALTH_FILE, 'utf8').trim();
  } catch {
    return info;
  }
  // Only loopback URLs are accepted: a tampered file must not turn this into an
  // outbound request probe.
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base)) {
    info.error = 'INVALID_HEALTH_URL';
    info.stale = true;
    return info;
  }
  try {
    const response = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(1500) });
    info.httpStatus = response.status;
    info.ready = response.ok && (await response.text()).trim() === 'ready';
    info.stale = !info.ready;
  } catch (error) {
    info.error = error && error.name === 'TimeoutError' ? 'HEALTH_TIMEOUT' : 'HEALTH_UNREACHABLE';
    info.stale = true;
  }
  return info;
}

function collectAgentRoutingChecks() {
  const checks = [];
  for (const [agentId, agent] of Object.entries(AGENTS)) {
    for (const role of Object.keys(agent?.modes || {})) {
      const info = routingFor(agentId, role);
      checks.push({ agentId, role, routingConsistent: info.routingConsistent, code: info.code });
    }
  }
  return checks;
}

async function toolBrokerStatus(ctx) {
  const pending = approvals.listPending().filter((record) => record.status === 'pending').length;
  const running = loadRunningJobs().filter((job) => ['queued', 'approval_pending', 'running'].includes(job.status)).length;
  const tunnel = await readTunnelHealth();
  const catalogSnapshot = CATALOG.snapshot({ sessionId: sessionOf(ctx) });
  const confinement = readConfinementConfig(STATE_DIR, policy, process.env);
  const diagnostics = evaluateDiagnostics({
    brokerReady: true,
    tunnel,
    catalog: catalogSnapshot,
    expectedCatalogHash: EXPECTED_CATALOG_HASH,
    observedHostCatalog: null,
    approvalsPending: pending,
    confinement,
    isolationViolations: ISOLATION_STATS.count,
    lastIsolationViolation: ISOLATION_STATS.last,
    routing: ROUTING,
    agentRoutingChecks: collectAgentRoutingChecks()
  });
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, result: 'ok' });
  return textResult({
    status: 'ready',
    plane: SERVER_INFO,
    defaultProject: DEFAULT_PROJECT,
    projects: [...PROJECTS.values()].map((project) => ({
      id: project.id,
      displayName: project.displayName || project.id,
      enabled: project.enabled,
      workspace: project.workspace,
      roles: [...project.allowedRoles],
      agents: [...project.allowedAgents],
      safetyPolicy: project.safetyPolicy || null
    })),
    policyVersion: policy.version,
    tunnel,
    catalog: catalogSnapshot,
    confinement,
    diagnostics,
    agents: listAgents(AGENTS, { env: buildChildEnv() }),
    availability: { source: 'shared-cache', cacheTtlMs: AGENT_CACHE_MS },
    approvalsPending: pending,
    jobsRunning: running,
    relay: {
      instanceId: INSTANCE_ID,
      waitDefaultMs: RELAY.waitDefaultMs,
      waitMaxMs: RELAY.waitMaxMs,
      heartbeatStaleMs: RELAY.heartbeatStaleMs,
      monitor: monitor.stats(),
      agentMonitor: agentMonitor.stats(),
      delivery: 'on-demand (jobs.wait / jobs.get_result); no unsolicited ChatGPT message injection'
    },
    auditRecordsThisProcess: audit.count,
    limits: LIMITS,
    registeredTools: catalogSnapshot.registeredTools,
    sessionListedTools: catalogSnapshot.sessionListedTools,
    sessionVerifiedCallableTools: catalogSnapshot.sessionVerifiedCallableTools,
    hostCallableExposure: catalogSnapshot.hostCallableExposure,
    exposedToolsNote: 'exposedTools is a legacy alias for server registeredTools only. It does NOT prove ChatGPT host exposure or callability; check sessionListedTools, sessionVerifiedCallableTools, and hostCallableExposure.',
    exposedTools: [...TOOL_NAMES]
  });
}

function loadRunningJobs() {
  const records = [];
  const roots = [JOBS_DIR, ...PROJECTS.keys().map((id) => path.join(JOBS_DIR, id))];
  for (const root of roots) {
    let names;
    try {
      names = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of names) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        records.push(JSON.parse(fs.readFileSync(path.join(root, entry.name), 'utf8')));
      } catch { /* torn record */ }
    }
  }
  return records;
}

function toolSessionStatus(ctx) {
  const catalogSnapshot = CATALOG.snapshot({ sessionId: sessionOf(ctx) });
  const confinement = readConfinementConfig(STATE_DIR, policy, process.env);
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, result: 'ok' });
  return textResult({
    status: 'bound',
    sessionId: sessionOf(ctx),
    sessionSource: sessionSourceOf(ctx),
    sessionNote: 'Session ids are correlation metadata supplied by the MCP host, not an authenticated identity. Project isolation is the access boundary; cross-session reads require a local approval.',
    defaultProject: DEFAULT_PROJECT,
    projects: [...PROJECTS.values()].map((project) => ({
      id: project.id,
      enabled: project.enabled,
      workspace: project.workspace
    })),
    approvalMode: 'approval-v2-confined-read-only',
    approvalTtlSeconds: policy.approvalTtlSeconds,
    confinement,
    catalog: {
      mode: catalogSnapshot.mode,
      listChanged: catalogSnapshot.listChanged,
      catalogVersion: catalogSnapshot.catalogVersion,
      catalogHash: catalogSnapshot.catalogHash,
      sessionCatalogHash: catalogSnapshot.sessionCatalogHash,
      sessionListedAt: catalogSnapshot.sessionListedAt,
      sessionListedTools: catalogSnapshot.sessionListedTools,
      sessionVerifiedCallableTools: catalogSnapshot.sessionVerifiedCallableTools,
      sessionInventoryStale: catalogSnapshot.sessionInventoryStale,
      hostCatalogFreshness: 'UNKNOWN',
      hostCallableExposure: catalogSnapshot.hostCallableExposure
    },
    registeredTools: catalogSnapshot.registeredTools,
    sessionListedTools: catalogSnapshot.sessionListedTools,
    sessionVerifiedCallableTools: catalogSnapshot.sessionVerifiedCallableTools,
    hostCallableExposure: catalogSnapshot.hostCallableExposure,
    exposedToolsNote: 'exposedTools lists server-registered tools for backward compatibility only and does not prove host-side callability.',
    exposedTools: CATALOG.getRegisteredTools().map((tool) => ({
      name: tool.name,
      readOnly: tool.annotations?.readOnlyHint === true,
      classification: classifyCapability(tool.name).classification
    }))
  });
}

function toolInspect(ctx, args) {
  const project = projectFromArgs(args);
  const resolved = resolveUserPath(project, args.path || '.');
  if (!resolved.ok) return errorResult(resolved.reason, 'workspace.inspect');
  let stat;
  try {
    stat = fs.statSync(resolved.realPath);
  } catch {
    return errorResult('PATH_NOT_FOUND', args.path);
  }
  if (!stat.isDirectory()) return errorResult('PATH_NOT_DIRECTORY', args.path);

  const depth = Math.max(1, Math.min(4, Number(args.depth) || 2));
  const entries = [];
  const walk = (dir, level) => {
    if (level > depth || entries.length >= LIMITS.maxInspectEntries) return;
    let children;
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (entries.length >= LIMITS.maxInspectEntries) return;
      const full = path.join(dir, child.name);
      const relative = relativeOf(project, full);
      if (isDeniedRelative(project, relative)) continue;
      const isDir = child.isDirectory();
      if (isDir && SKIP_DIRS.has(child.name)) continue;
      if (child.isSymbolicLink()) {
        entries.push({ path: relative, type: 'reparse_point', skipped: true });
        continue;
      }
      const entry = { path: relative, type: isDir ? 'directory' : 'file' };
      if (!isDir) {
        try { entry.bytes = fs.statSync(full).size; } catch { entry.bytes = null; }
      }
      entries.push(entry);
      if (isDir) walk(full, level + 1);
    }
  };
  walk(resolved.realPath, 1);
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, projectId: project.id, target: resolved.relative, result: 'ok' });
  return textResult({ status: 'ok', project: project.id, root: resolved.relative || '.', depth, count: entries.length, entries });
}

function toolReadFile(ctx, args) {
  const project = projectFromArgs(args);
  const resolved = resolveUserPath(project, args.path);
  if (!resolved.ok) return errorResult(resolved.reason, args.path);
  let stat;
  try {
    stat = fs.statSync(resolved.realPath);
  } catch {
    return errorResult('PATH_NOT_FOUND', args.path);
  }
  if (!stat.isFile()) return errorResult('PATH_NOT_FILE', args.path);
  const limit = Math.min(Number(args.maxBytes) || LIMITS.maxReadBytes, LIMITS.maxReadBytes);
  if (stat.size > limit) return errorResult('FILE_TOO_LARGE', `size=${stat.size} limit=${limit}`);
  const buffer = fs.readFileSync(resolved.realPath);
  if (looksBinary(buffer)) return errorResult('BINARY_FILE_DENIED', args.path);
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, projectId: project.id, target: resolved.relative, result: 'ok' });
  return textResult({
    status: 'ok',
    project: project.id,
    path: resolved.relative,
    bytes: buffer.length,
    sha256: sha256(buffer),
    content: buffer.toString('utf8')
  });
}

function toolSearch(ctx, args) {
  const project = projectFromArgs(args);
  const query = String(args.query || '');
  if (query.length < 2 || query.length > 200) return errorResult('QUERY_LENGTH', '2-200 characters');
  const resolved = resolveUserPath(project, args.path || '.');
  if (!resolved.ok) return errorResult(resolved.reason, args.path);
  const maxResults = Math.min(Number(args.maxResults) || 50, LIMITS.maxSearchResults);

  let matcher;
  if (args.regex) {
    try {
      matcher = new RegExp(query, 'i');
    } catch {
      return errorResult('INVALID_REGEX', 'query');
    }
  }

  const results = [];
  const needle = query.toLowerCase();
  const files = [];
  walkFiles(resolved.realPath, (full) => { files.push(full); }, LIMITS.maxSearchFiles);

  for (const full of files) {
    if (results.length >= maxResults) break;
    const relative = relativeOf(project, full);
    if (isDeniedRelative(project, relative)) continue;
    let stat;
    try { stat = fs.statSync(full); } catch { continue; }
    if (!stat.isFile() || stat.size > LIMITS.maxReadBytes) continue;
    let buffer;
    try { buffer = fs.readFileSync(full); } catch { continue; }
    if (looksBinary(buffer)) continue;
    const lines = buffer.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length && results.length < maxResults; i += 1) {
      const hit = matcher ? matcher.test(lines[i]) : lines[i].toLowerCase().includes(needle);
      if (hit) {
        results.push({
          path: relative,
          line: i + 1,
          preview: lines[i].trim().slice(0, 160)
        });
      }
    }
  }
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, projectId: project.id, target: resolved.relative, result: 'ok', matches: results.length });
  return textResult({ status: 'ok', project: project.id, query, searchedFiles: files.length, count: results.length, results });
}

async function runGit(project, commandId, timeoutMs) {
  let commandPolicy;
  try {
    commandPolicy = commandFor(project, commandId);
  } catch (error) {
    return { ok: false, code: null, out: '', err: '', error: String(error.message || error) };
  }
  const plan = commandPolicy.plan([]);
  return new Promise((resolve) => {
    const child = spawn(plan.command, plan.args, {
      cwd: project.workspace,
      shell: false,
      windowsHide: true,
      env: buildChildEnv({
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0'
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    const cap = LIMITS.maxArtifactBytes;
    child.stdout.on('data', (chunk) => { if (out.length < cap) out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { if (err.length < cap) err += chunk.toString('utf8'); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* noop */ } }, timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, code: null, out, err, error: String(error.message) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out, err, error: null }); });
  });
}

async function toolDiff(ctx) {
  const project = projectFromArgs({ ...ctx.args, project: ctx.args?.project });
  const status = await runGit(project, 'git_status', 20000);
  if (status.error) {
    audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, projectId: project.id, result: 'error', error: status.error });
    return errorResult(status.error.split(':')[0] || 'GIT_UNAVAILABLE', status.error);
  }
  const notGitRepo = !status.ok && /not a git repository/i.test(String(status.err || ''));
  if (notGitRepo) {
    audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, projectId: project.id, result: 'not_a_git_repo' });
    return textResult({
      status: 'not_a_git_repo',
      isGitRepo: false,
      project: project.id,
      workspace: project.workspace,
      statusExitCode: status.code,
      statusText: '',
      diffStat: '',
      error: (status.err || 'not a git repository').trim()
    });
  }
  const stat = await runGit(project, 'git_diff_stat', 20000);
  const ok = status.ok && stat.ok;
  const errText = status.ok ? (stat.ok ? null : (stat.error || stat.err)) : status.err;
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, projectId: project.id, result: ok ? 'ok' : 'error' });
  return textResult({
    status: ok ? 'ok' : 'error',
    isGitRepo: true,
    project: project.id,
    workspace: project.workspace,
    statusExitCode: status.code,
    statusText: (status.out || '').trim(),
    diffStat: (stat.out || '').trim(),
    error: errText ? String(errText).trim() : null
  });
}

function toolJobStatus(ctx, args) {
  const project = projectFromArgs(args);
  const job = loadJob(args.jobId, project.id);
  if (!job || (job.projectId && job.projectId !== project.id)) return errorResult('JOB_NOT_FOUND', args.jobId);
  const session = authorizeSession(ctx, job, args, { operation: 'job_status_cross_session', target: `${project.id}:${job.jobId}` });
  if (!session.ok) return session.result;
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, jobId: job.jobId, result: 'ok' });
  return textResult({
    status: 'ok',
    job: {
      jobId: job.jobId,
      projectId: job.projectId,
      kind: job.kind || 'command',
      agentId: job.agentId || null,
      taskId: job.taskId || null,
      role: job.role || null,
      scope: job.scope || null,
      status: job.status,
      // Agent jobs use the canonical relay lifecycle; command jobs keep their
      // own passed/failed vocabulary. `terminal` is the single question callers
      // actually need in order to stop polling.
      lifecycle: lifecycleOf(job),
      resultState: (job.result && job.result.state) || null,
      terminal: TERMINAL_STATUSES.has(job.status) || ['passed', 'failed'].includes(job.status),
      commandId: job.commandId,
      testLabel: job.testLabel,
      exitCode: job.exitCode,
      timedOut: job.timedOut,
      cancelled: job.cancelled || false,
      error: job.error || null,
      sensitiveOutput: job.sensitiveOutput || false,
      scopeViolation: job.scopeViolation || null,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.durationMs ?? null,
      stdoutBytes: job.stdoutBytes,
      stderrBytes: job.stderrBytes,
      truncated: job.truncated,
      resultId: job.resultId || null,
      sameSession: sameSession(job, ctx)
    }
  });
}

/**
 * Cross-session artifact access needs an explicit local approval. Within one
 * project the session id is the boundary, so a mismatched caller is refused
 * instead of being silently widened.
 */
function authorizeSession(ctx, job, args, { operation, target }) {
  if (sameSession(job, ctx)) return { ok: true };
  const hash = hashPayload({ tool: ctx.tool, args: { project: job.projectId, jobId: job.jobId, cross_session: true } });
  if (!args.cross_session) {
    recordIsolationViolation('SESSION_SCOPE_DENIED', {
      tool: ctx.tool,
      jobId: job.jobId,
      projectId: job.projectId,
      sessionId: sessionOf(ctx)
    });
    audit.record({
      event: 'session.denied',
      tool: ctx.tool,
      jobId: job.jobId,
      projectId: job.projectId,
      reason: 'SESSION_SCOPE_DENIED'
    });
    return { ok: false, result: errorResult('SESSION_SCOPE_DENIED', job.jobId) };
  }
  if (!args.approval_id) {
    return { ok: false, result: requireApproval(ctx, {
      tool: ctx.tool,
      args: { project: job.projectId, jobId: job.jobId, cross_session: true },
      operation,
      target,
      summary: `cross-session read of job ${job.jobId} in ${job.projectId}`,
      preview: `JOB: ${job.jobId}\nPROJECT: ${job.projectId}\nOWNER SESSION: ${job.hostSessionId || 'local-session'}\nCALLER SESSION: ${sessionOf(ctx)}\nROLE: ${job.role || 'unknown'}\nAGENT: ${job.agentId || 'n/a'}`,
      context: {
        project: job.projectId,
        agentId: job.agentId || null,
        role: job.role || null,
        requestedScope: [`job:${job.jobId}`],
        whyApprovalRequired: 'Cross-session access crosses session isolation boundaries and requires explicit local human approval.',
        trustGrant: { applicable: false, status: 'not_applicable', reason: 'Trust Grants never authorize cross-session access.' }
      }
    }) };
  }
  const decision = consumeApproval(ctx, args.approval_id, hash, target);
  if (!decision.ok) return { ok: false, result: errorResult(decision.reason, 'approval') };
  audit.record({ event: 'session.cross_approved', tool: ctx.tool, jobId: job.jobId, projectId: job.projectId });
  return { ok: true };
}

function toolGetArtifact(ctx, args) {
  const project = projectFromArgs(args);
  const job = loadJob(args.jobId, project.id);
  if (!job || (job.projectId && job.projectId !== project.id)) return errorResult('JOB_NOT_FOUND', args.jobId);
  if (['queued', 'approval_pending', 'running', 'collecting'].includes(job.status)) {
    return errorResult('ARTIFACT_NOT_READY', job.status);
  }
  const session = authorizeSession(ctx, job, args, { operation: 'artifact_cross_session', target: `${project.id}:${job.jobId}` });
  if (!session.ok) return session.result;
  if (job.sensitiveOutput) {
    return errorResult('ARTIFACT_WITHHELD_SENSITIVE', args.jobId);
  }
  // Agent jobs split stdout/stderr; the legacy combined view is preserved so
  // existing callers keep working.
  if (job.kind === 'agent') {
    const stdout = STORE.readStream(job.jobId, project.id, 'stdout', {
      offsetBytes: Math.max(0, Number(args.offsetBytes) || 0),
      maxBytes: LIMITS.maxArtifactBytes
    });
    const stderr = STORE.readStream(job.jobId, project.id, 'stderr', { offsetBytes: 0, maxBytes: 1 });
    if (!stdout.ok) return errorResult('ARTIFACT_NOT_FOUND', args.jobId);
    audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, jobId: job.jobId, result: 'ok' });
    return textResult({
      status: 'ok',
      jobId: job.jobId,
      projectId: job.projectId,
      jobStatus: job.status,
      exitCode: job.exitCode,
      totalBytes: stdout.totalBytes,
      offsetBytes: stdout.offsetBytes,
      returnedBytes: stdout.returnedBytes,
      eof: stdout.eof,
      truncated: !stdout.eof,
      sha256: stdout.sha256,
      stderrBytes: stderr.ok ? stderr.totalBytes : 0,
      content: stdout.content
    });
  }
  // Artifacts must live strictly inside this project's canonical artifact directory.
  const allowedRoot = fs.realpathSync.native(artifactsDirFor(project.id));
  let resolvedArtifact;
  try {
    resolvedArtifact = fs.realpathSync.native(job.artifact);
  } catch {
    return errorResult('ARTIFACT_NOT_FOUND', args.jobId);
  }
  if (!isInside(allowedRoot, resolvedArtifact)) {
    recordIsolationViolation('ARTIFACT_OUTSIDE_PROJECT', { projectId: project.id, jobId: args.jobId });
    return errorResult('ARTIFACT_OUTSIDE_PROJECT', args.jobId);
  }
  let buffer;
  try {
    buffer = fs.readFileSync(resolvedArtifact);
  } catch {
    return errorResult('ARTIFACT_NOT_FOUND', args.jobId);
  }
  const offset = Math.max(0, Number(args.offsetBytes) || 0);
  const slice = buffer.subarray(offset, offset + LIMITS.maxArtifactBytes);
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, jobId: job.jobId, result: 'ok' });
  return textResult({
    status: 'ok',
    jobId: job.jobId,
    projectId: job.projectId,
    jobStatus: job.status,
    exitCode: job.exitCode,
    totalBytes: buffer.length,
    offsetBytes: offset,
    returnedBytes: slice.length,
    truncated: offset + slice.length < buffer.length,
    sha256: sha256(buffer),
    content: slice.toString('utf8')
  });
}

function preparePatches(project, patches) {
  if (!Array.isArray(patches) || patches.length === 0 || patches.length > LIMITS.maxPatchFiles) {
    return { ok: false, reason: 'PATCH_COUNT_INVALID' };
  }
  const prepared = [];
  for (const patch of patches) {
    if (!patch || typeof patch.path !== 'string' || typeof patch.oldText !== 'string' || typeof patch.newText !== 'string') {
      return { ok: false, reason: 'PATCH_SHAPE_INVALID' };
    }
    if (!/^[a-f0-9]{64}$/i.test(String(patch.expectedSha256 || ''))) {
      return { ok: false, reason: 'PATCH_SHA256_INVALID' };
    }
    if (patch.oldText.length === 0 || patch.newText.length > LIMITS.maxReadBytes) {
      return { ok: false, reason: 'PATCH_TEXT_INVALID' };
    }
    const resolved = resolveUserPath(project, patch.path);
    if (!resolved.ok) return { ok: false, reason: resolved.reason, path: patch.path };
    let stat;
    try { stat = fs.statSync(resolved.realPath); } catch { return { ok: false, reason: 'PATCH_TARGET_MISSING', path: patch.path }; }
    if (!stat.isFile()) return { ok: false, reason: 'PATCH_TARGET_NOT_FILE', path: patch.path };
    const current = fs.readFileSync(resolved.realPath);
    const currentSha = sha256(current);
    if (currentSha !== String(patch.expectedSha256).toLowerCase()) {
      return { ok: false, reason: 'PATCH_PRECONDITION_FAILED', path: patch.path, currentSha256: currentSha };
    }
    const text = current.toString('utf8');
    const first = text.indexOf(patch.oldText);
    if (first < 0) return { ok: false, reason: 'PATCH_OLD_TEXT_NOT_FOUND', path: patch.path };
    if (text.indexOf(patch.oldText, first + 1) >= 0) {
      return { ok: false, reason: 'PATCH_OLD_TEXT_NOT_UNIQUE', path: patch.path };
    }
    const updated = text.slice(0, first) + patch.newText + text.slice(first + patch.oldText.length);
    const updatedBuffer = Buffer.from(updated, 'utf8');
    prepared.push({
      relative: resolved.relative,
      realPath: resolved.realPath,
      expectedSha256: currentSha,
      newSha256: sha256(updatedBuffer),
      bytesBefore: current.length,
      bytesAfter: updatedBuffer.length,
      updatedBuffer
    });
  }
  return { ok: true, prepared };
}

function executePreparedPatches({ ctx, project, prepared, target, summary, approvalId = null, authorization = null }) {
  // First pass: verify every precondition before writing anything. A later file
  // failing must not leave earlier files applied.
  const snapshots = [];
  for (const item of prepared.prepared) {
    const current = fs.readFileSync(item.realPath);
    if (sha256(current) !== item.expectedSha256) {
      audit.record({
        event: 'write.rejected',
        tool: ctx.tool,
        projectId: project.id,
        approvalId,
        leaseId: authorization?.leaseId || null,
        target: item.relative,
        result: 'precondition_changed',
        applied: []
      });
      return errorResult('PATCH_PRECONDITION_CHANGED', item.relative);
    }
    snapshots.push({ item, current });
  }

  // Reserve the lease apply slot before the write. A failed write still consumes
  // the slot, so retries cannot exceed the cumulative cap.
  if (authorization?.leaseId) {
    const reserved = LEASES.recordUse(authorization.leaseId, { policyVersion: policy.version });
    if (!reserved.ok) return errorResult(reserved.reason, authorization.leaseId);
  }

  const applied = [];
  try {
    for (const { item } of snapshots) {
      const temp = `${item.realPath}.chathand-${randomUUID()}.tmp`;
      fs.writeFileSync(temp, item.updatedBuffer, { mode: 0o600 });
      fs.renameSync(temp, item.realPath);
      applied.push({ path: item.relative, bytesBefore: item.bytesBefore, bytesAfter: item.bytesAfter, sha256: item.newSha256 });
    }
  } catch (error) {
    audit.record({
      event: 'write.partial_failure',
      tool: ctx.tool,
      projectId: project.id,
      approvalId,
      leaseId: authorization?.leaseId || null,
      target,
      error: String(error.message || error).slice(0, 300),
      applied
    });
    return errorResult('PATCH_WRITE_FAILED', error.message);
  }

  const record = audit.record({
    event: 'write.applied',
    tool: ctx.tool,
    sessionId: ctx.sessionId,
    requestId: ctx.requestId,
    projectId: project.id,
    approvalId,
    leaseId: authorization?.leaseId || null,
    authorization: authorization ? authorization.mode : 'manual_approval',
    decisionId: authorization?.decisionId || null,
    operation: 'apply_patch',
    target,
    summary,
    result: 'applied',
    applied
  });
  return textResult({
    status: 'applied',
    project: project.id,
    approvalId,
    authorization: authorization ? authorization.mode : 'manual_approval',
    leaseId: authorization?.leaseId || null,
    decisionId: authorization?.decisionId || null,
    auditId: record.auditId,
    applied
  });
}

function toolApplyPatch(ctx, args) {
  const project = projectFromArgs(args);
  const prepared = preparePatches(project, args.patches);
  if (!prepared.ok) return errorResult(prepared.reason, prepared.path || 'patches');

  const operation = 'apply_patch';
  const target = prepared.prepared.map((item) => item.relative).join(', ');
  const summary = String(args.summary || '').slice(0, 300);
  const approvalPayload = { tool: ctx.tool, args: { project: project.id, summary, patches: args.patches } };
  const hash = hashPayload(approvalPayload);
  const leaseId = typeof args.lease_id === 'string' && args.lease_id ? args.lease_id : null;
  if (leaseId && args.approval_id) {
    return errorResult('AUTHORIZATION_CONFLICT', 'lease_id and approval_id are mutually exclusive');
  }

  if (leaseId) {
    for (const item of prepared.prepared) {
      const rel = String(item.relative || '').replace(/\\/g, '/');
      if (isProtectedWriteRelative(project, rel)) {
        return errorResult('PROTECTED_WRITE_PATH_DENIED', rel);
      }
    }
    const facts = {
      project: { id: project.id, workspace: project.workspace },
      patches: prepared.prepared.map((item) => ({ relative: item.relative, bytesAfter: item.bytesAfter })),
      totalBytes: prepared.prepared.reduce((total, item) => total + item.bytesAfter, 0),
      repo: gitIdentity(project),
      planHash: hashPayload({
        project: project.id,
        patches: prepared.prepared.map((item) => ({
          relative: item.relative,
          expectedSha256: item.expectedSha256,
          newSha256: item.newSha256
        })),
        policyVersion: policy.version
      })
    };
    const authorization = authorizeGated({ ctx, operation, facts, leaseId });
    if (authorization.decision === DECISION.DENY) {
      return errorResult(authorization.reasonCode, target);
    }
    if (authorization.decision === DECISION.ALLOW_SCOPED) {
      return executePreparedPatches({
        ctx,
        project,
        prepared,
        target,
        summary,
        authorization: {
          mode: 'scoped_lease',
          leaseId: authorization.lease.leaseId,
          decisionId: authorization.decisionId
        }
      });
    }
    // REQUIRE: fall through to the existing single-use local approval flow.
  }

  if (!args.approval_id) {
    const repo = gitIdentity(project);
    return requireApproval(ctx, {
      tool: ctx.tool,
      args: approvalPayload.args,
      operation,
      target,
      summary,
      context: {
        project: project.id,
        branch: repo?.branch || null,
        head: repo?.head || null,
        requestedScope: prepared.prepared.map((item) => item.relative),
        whyApprovalRequired: 'File write operation (workspace.apply_patch) requires explicit human approval or a verified Tier-2 scoped lease.',
        trustGrant: { applicable: false, status: 'not_applicable', reason: 'Writer Trust Grants cover agent.run only; workspace.apply_patch uses explicit approval or Tier-2 lease.' }
      }
    });
  }

  const decision = consumeApproval(ctx, args.approval_id, hash, target);
  if (!decision.ok) return errorResult(decision.reason, 'approval');

  return executePreparedPatches({ ctx, project, prepared, target, summary, approvalId: args.approval_id });
}

function toolRunTests(ctx, args) {
  const project = projectFromArgs(args);
  const resolved = resolveUserPath(project, args.testPath);
  if (!resolved.ok) return errorResult(resolved.reason, args.testPath);
  const relative = resolved.relative.replace(/\\/g, '/');
  const normalized = relative.toLowerCase();
  if (!project.testRoots.some((root) => normalized === root || normalized.startsWith(`${root}/`))) {
    return errorResult('TEST_PATH_OUTSIDE_ALLOWED_ROOTS', `allowed=${project.testRoots.join(',')}`);
  }
  let keyword;
  try {
    keyword = CommandPolicy.validateKeyword(args.keyword);
  } catch (error) {
    return errorResult(String(error.message), 'keyword');
  }

  const rawArgs = [relative, ...(keyword ? ['-k', keyword] : [])];
  let plan;
  try {
    plan = commandFor(project, 'focused_tests').plan(rawArgs);
  } catch (error) {
    return errorResult(String(error.message), 'focused_tests');
  }

  const approvalPayload = { tool: ctx.tool, args: { project: project.id, testPath: relative, keyword: keyword || null } };
  const hash = hashPayload(approvalPayload);

  if (!args.approval_id) {
    const repo = gitIdentity(project);
    return requireApproval(ctx, {
      tool: ctx.tool,
      args: approvalPayload.args,
      operation: 'run_tests',
      target: relative,
      summary: `pytest ${relative}${keyword ? ` -k "${keyword}"` : ''}`,
      context: {
        project: project.id,
        branch: repo?.branch || null,
        head: repo?.head || null,
        requestedScope: [relative],
        whyApprovalRequired: 'Executing repository tests runs arbitrary project code and requires explicit human approval.',
        trustGrant: { applicable: false, status: 'not_applicable', reason: 'Trust Grants do not authorize arbitrary test execution.' }
      }
    });
  }

  const decision = consumeApproval(ctx, args.approval_id, hash, relative);
  if (!decision.ok) return errorResult(decision.reason, 'approval');

  const job = startJob({ project, commandId: 'focused_tests', plan, testLabel: relative, hostSessionId: sessionOf(ctx) });
  return textResult({
    status: 'started',
    project: project.id,
    jobId: job.jobId,
    approvalId: args.approval_id,
    commandId: 'focused_tests',
    testPath: relative,
    keyword: keyword || null,
    poll: 'workspace.job_status'
  }, { readOnly: false });
}

function toolRunCommand(ctx, args) {
  const project = projectFromArgs(args);
  const commandId = String(args.commandId || '');
  const definition = policy.commands?.[commandId];
  if (!definition || definition.exposed !== true) return errorResult('COMMAND_NOT_ALLOWED', commandId);
  if (!project.allowedCommands.has(commandId)) return errorResult('COMMAND_NOT_ALLOWED_FOR_PROJECT', commandId);
  if (Array.isArray(args.args) && args.args.length > 0) return errorResult('ARG_REJECTED', 'extra arguments are not permitted for allowlisted commands');

  let plan;
  try {
    plan = commandFor(project, commandId).plan([]);
  } catch (error) {
    return errorResult(String(error.message), commandId);
  }

  const approvalPayload = { tool: ctx.tool, args: { project: project.id, commandId } };
  const hash = hashPayload(approvalPayload);

  const facts = {
    project: { id: project.id, workspace: project.workspace },
    command: {
      commandId,
      executable: plan.command,
      args: plan.args,
      expectedArgs: definition.args,
      cwd: project.workspace,
      readOnly: definition.readOnly === true,
      exposed: definition.exposed === true
    },
    planHash: hashPayload({
      commandId,
      executable: plan.command,
      args: plan.args,
      cwd: project.workspace,
      policyVersion: policy.version
    })
  };
  const authorization = authorizeGated({ ctx, operation: 'run_command', facts });

  if (authorization.decision === DECISION.DENY) {
    return errorResult(authorization.reasonCode, commandId);
  }

  if (authorization.decision === DECISION.ALLOW_AUTO && !args.approval_id) {
    const job = startJob({
      project,
      commandId,
      plan,
      testLabel: null,
      hostSessionId: sessionOf(ctx),
      authorization: { mode: 'auto_tier1', decisionId: authorization.decisionId }
    });
    audit.record({
      event: 'policy.executed',
      decisionId: authorization.decisionId,
      tool: ctx.tool,
      jobId: job.jobId,
      operation: 'run_command',
      commandId,
      result: 'started'
    });
    return textResult({
      status: 'started',
      project: project.id,
      jobId: job.jobId,
      commandId,
      authorization: 'auto_tier1',
      decisionId: authorization.decisionId,
      poll: 'workspace.job_status'
    }, { readOnly: false });
  }

  // Approval V2: genuinely confined, allowlisted, fixed-argument, no-shell
  // read-only inspection commands may execute without repeated manual approval
  // unless an explicit manual mode override or kill switch is active.
  const confinementConfig = readConfinementConfig(STATE_DIR, policy, process.env);
  const commandVerification = verifyConfinedReadOnlyCommand({
    project,
    commandId,
    definition,
    plan,
    extraArgs: args.args || [],
    allowedExeRoots: policy.allowedExeRoots || [],
    confinementConfig
  });
  const capability = classifyCapability(ctx.tool, { commandVerification });

  if (capability.confinedReadOnly && !capability.requiresApproval && !args.approval_id) {
    const decisionId = randomUUID();
    const job = startJob({
      project,
      commandId,
      plan,
      testLabel: null,
      hostSessionId: sessionOf(ctx),
      authorization: { mode: 'confined_read_only', decisionId }
    });
    audit.record({
      event: 'confinement.executed',
      decisionId,
      tool: ctx.tool,
      projectId: project.id,
      sessionId: ctx.sessionId,
      jobId: job.jobId,
      operation: 'run_command',
      commandId,
      reasonCode: capability.reasonCode,
      result: 'started'
    });
    return textResult({
      status: 'started',
      project: project.id,
      jobId: job.jobId,
      commandId,
      authorization: 'confined_read_only',
      decisionId,
      poll: 'workspace.job_status'
    }, { readOnly: true });
  }

  if (!args.approval_id) {
    const repo = gitIdentity(project);
    return requireApproval(ctx, {
      tool: ctx.tool,
      args: approvalPayload.args,
      operation: 'run_command',
      target: path.basename(plan.command),
      summary: `${commandId} (${[path.basename(plan.command), ...plan.args].join(' ')})`,
      context: {
        project: project.id,
        branch: repo?.branch || null,
        head: repo?.head || null,
        requestedScope: [commandId],
        whyApprovalRequired: capability.explanation,
        trustGrant: { applicable: false, status: 'not_applicable', reason: 'Trust Grants apply only to scoped writer agent.run launches.' }
      }
    });
  }

  const decision = consumeApproval(ctx, args.approval_id, hash, path.basename(plan.command));
  if (!decision.ok) return errorResult(decision.reason, 'approval');

  const job = startJob({ project, commandId, plan, testLabel: null, hostSessionId: sessionOf(ctx) });
  return textResult({ status: 'started', project: project.id, jobId: job.jobId, approvalId: args.approval_id, commandId, poll: 'workspace.job_status' }, { readOnly: false });
}

function toolAgentList(ctx) {
  audit.record({ event: 'tool.invoked', tool: ctx.tool, sessionId: ctx.sessionId, requestId: ctx.requestId, result: 'ok' });
  const agents = listAgents(AGENTS, { env: buildChildEnv() }).map((agent) => ({
    ...agent,
    routingPolicyVersion: ROUTING.manifest?.policyVersion || null,
    routingValid: ROUTING.ok,
    routing: Object.fromEntries((agent.modes || []).map((mode) => [mode, routingFor(agent.agentId, mode)]))
  }));
  return textResult({
    status: 'ok',
    defaultProject: DEFAULT_PROJECT,
    availability: { source: 'shared-cache', cacheTtlMs: AGENT_CACHE_MS },
    routing: {
      policyVersion: ROUTING.manifest?.policyVersion || null,
      valid: ROUTING.ok,
      errors: ROUTING.ok ? [] : (ROUTING.errors || []).slice(0, 5),
      preflight: { passed: ROUTING_PREFLIGHT.passed, verifiedAt: ROUTING_PREFLIGHT.verifiedAt, liveSmoke: ROUTING_PREFLIGHT.liveSmoke },
      outputTokenCap: 'unsupported'
    },
    projects: [...PROJECTS.values()].map((project) => ({
      id: project.id,
      enabled: project.enabled,
      allowedAgents: [...project.allowedAgents],
      allowedRoles: [...project.allowedRoles]
    })),
    agents
  });
}

async function toolAgentRun(ctx, args) {
  const project = projectFromArgs(args);
  const agentId = String(args.agentId || '');
  const agent = AGENTS[agentId];
  if (!agent) return errorResult('AGENT_NOT_REGISTERED', agentId);
  if (!project.allowedAgents.has(agentId)) return errorResult('AGENT_NOT_ALLOWED_FOR_PROJECT', agentId);

  const role = String(args.role || '');
  if (!project.allowedRoles.has(role)) return errorResult('ROLE_NOT_ALLOWED_FOR_PROJECT', role);
  if (!agent.modes?.[role]) return errorResult('ROLE_NOT_SUPPORTED_BY_AGENT', `${agentId}:${role}`);

  const grantId = typeof args.trust_grant_id === 'string' && args.trust_grant_id ? args.trust_grant_id : null;
  if (grantId && args.approval_id) {
    audit.record({ event: 'trust_grant.denied', grantId, projectId: project.id, agentId, role, reason: 'AUTHORIZATION_CONFLICT', result: 'denied' });
    return errorResult('AUTHORIZATION_CONFLICT', 'trust_grant_id and approval_id are mutually exclusive');
  }
  if (grantId && !/^[a-f0-9-]{36}$/.test(grantId)) {
    audit.record({ event: 'trust_grant.denied', grantId: String(grantId).slice(0, 80), projectId: project.id, agentId, role, reason: 'GRANT_NOT_FOUND', result: 'denied' });
    return errorResult('TRUST_GRANT_DENIED', 'GRANT_NOT_FOUND');
  }
  // read_only grants are disabled until read confinement exists. Manual
  // read_only runs still require the normal human approval path below.
  if (grantId && role === 'read_only') {
    audit.record({ event: 'trust_grant.denied', grantId, projectId: project.id, agentId, role, reason: 'GRANT_READ_ONLY_DISABLED', result: 'denied' });
    return errorResult('TRUST_GRANT_DENIED', 'GRANT_READ_ONLY_DISABLED');
  }

  const cwdInput = typeof args.cwd === 'string' && args.cwd ? args.cwd : '.';
  const cwdResolved = resolveUserPath(project, cwdInput);
  if (!cwdResolved.ok) return errorResult(cwdResolved.reason, cwdInput);
  let cwdStat;
  try { cwdStat = fs.statSync(cwdResolved.realPath); } catch { return errorResult('CWD_NOT_FOUND', cwdInput); }
  if (!cwdStat.isDirectory()) return errorResult('CWD_NOT_DIRECTORY', cwdInput);

  let scope = [];
  if (role === 'writer') {
    if (!Array.isArray(args.scope) || args.scope.length === 0) {
      return errorResult('SCOPE_REQUIRED', 'writer launches require a non-empty file scope');
    }
    for (const entry of args.scope) {
      const resolved = resolveUserPath(project, entry);
      if (!resolved.ok) return errorResult(resolved.reason, String(entry));
      const relative = resolved.relative.replace(/\\/g, '/');
      if (!relative) return errorResult('SCOPE_INVALID', String(entry));
      scope.push(relative);
    }
    scope = [...new Set(scope)];
  } else if (Array.isArray(args.scope) && args.scope.length > 0) {
    return errorResult('SCOPE_NOT_ALLOWED_FOR_READ_ONLY', 'read_only launches must not declare a write scope');
  }

  const prompt = typeof args.prompt === 'string' ? args.prompt : '';
  if (!prompt.trim() || prompt.length > 20000 || prompt.includes('\u0000')) {
    return errorResult('PROMPT_REJECTED', 'prompt must be 1-20000 characters');
  }
  // A prompt is appended to argv bare. Anything that looks like a CLI flag could
  // change how the agent CLI parses the command line (for example --model=...),
  // so a flag-shaped prompt is refused outright.
  if (/^\s*-{1,2}[A-Za-z]/.test(prompt)) {
    return errorResult('PROMPT_REJECTED', 'prompt must not start with a CLI flag');
  }
  const taskId = String(args.taskId || `task-${sha256(Buffer.from(`${agentId}|${role}|${prompt}|${args.cwd || '.'}`)).slice(0, 12)}`);
  if (args.taskTitle !== undefined && args.taskTitle !== null && typeof args.taskTitle !== 'string') {
    return errorResult('TASK_TITLE_REJECTED', 'taskTitle must be a string');
  }
  const taskTitleRaw = typeof args.taskTitle === 'string' ? args.taskTitle.trim() : '';
  if (taskTitleRaw.length > 120
      || /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2028\u2029\u2066-\u2069]/.test(taskTitleRaw)) {
    return errorResult('TASK_TITLE_REJECTED', 'taskTitle must be 0-120 printable characters without control/bidi marks');
  }
  if (taskTitleRaw && detectSensitive(taskTitleRaw)) {
    return errorResult('TASK_TITLE_REJECTED', 'taskTitle must not contain credential-shaped text');
  }
  const taskTitle = taskTitleRaw || null;
  const timeoutSec = Math.max(10, Math.min(Number(args.timeoutSec) || 600, LIMITS.maxAgentSeconds));
  let plan;
  try {
    plan = buildAgentPlan(agentId, agent, role, prompt);
  } catch (error) {
    return errorResult(String(error.message), agentId);
  }
  plan.timeoutMs = Math.min(plan.timeoutMs, timeoutSec * 1000);

  // Routing is proven before an approval is ever requested: a launch that would
  // inherit a library default (or drift from the manifest) must not produce a
  // misleading approval.
  if (!ROUTING.ok) {
    audit.record({ event: 'agent.routing_invalid', agentId, role, errors: (ROUTING.errors || []).slice(0, 5), result: 'denied' });
    return errorResult('MODEL_CONFIG_INVALID', (ROUTING.errors || [])[0] || 'routing manifest invalid');
  }
  const routingCheck = checkRouting(ROUTING.manifest, agentId, role, plan.args, AGENTS[agentId]?.modes?.[role]?.args || []);
  if (!routingCheck.ok) {
    audit.record({ event: 'agent.routing_denied', agentId, role, code: routingCheck.code, detail: routingCheck.detail, result: 'denied' });
    return errorResult(routingCheck.code, routingCheck.detail);
  }

  // Live availability is proven before an approval is requested or consumed.
  // It runs after cheap argument/routing validation so an invalid call cannot
  // make the gateway spend a probe timeout. A failure is audited and creates
  // no approval, job, or process.
  // The approval-request path may use the 5 s shared cache; the execute path
  // (approval_id present) always forces a live probe. This keeps an unapproved
  // caller from spawning a CLI per request while still failing closed at the
  // point where a job can actually start.
  const availability = verifyAgent(agentId, agent, { env: buildChildEnv(), force: Boolean(args.approval_id) || Boolean(grantId) });
  if (!availability.available) {
    audit.record({
      event: 'agent.unavailable',
      tool: ctx.tool,
      sessionId: ctx.sessionId,
      requestId: ctx.requestId,
      agentId,
      role,
      status: availability.status,
      reason: availability.reason,
      checkedAt: availability.probe?.checkedAt || null,
      cached: availability.probe?.cached ?? null,
      exitCode: availability.probe?.exitCode ?? null,
      timedOut: availability.probe?.timedOut ?? null,
      result: 'denied'
    });
    const meta = [
      availability.status,
      availability.probe?.checkedAt ? `checkedAt=${availability.probe.checkedAt}` : null,
      availability.probe?.cached ? 'cached' : 'live'
    ].filter(Boolean).join(', ');
    return errorResult('AGENT_UNAVAILABLE', `${availability.reason || 'unavailable'} (${meta})`);
  }

  const cwdRelative = path.relative(project.workspace, cwdResolved.realPath).replace(/\\/g, '/') || '.';
  const target = `${project.id}:${agentId}:${cwdRelative}`;
  const approvalPayload = {
    tool: ctx.tool,
    args: { project: project.id, agentId, taskId, prompt, cwd: cwdRelative, role, scope, timeoutSec }
  };
  if (taskTitle) approvalPayload.args.taskTitle = taskTitle;
  const hash = hashPayload(approvalPayload);

  let trustGrant = null;
  let trustFacts = null;
  let grantBinding = null;
  if (grantId) {
    grantBinding = currentGrantBinding(agentId, role);
    if (!grantBinding.ok) {
      audit.record({ event: 'trust_grant.denied', grantId, projectId: project.id, agentId, role, reason: grantBinding.reason, result: 'denied' });
      return errorResult('TRUST_GRANT_DENIED', grantBinding.reason);
    }
    const repo = gitIdentity(project);
    if (!repo) {
      audit.record({ event: 'trust_grant.denied', grantId, projectId: project.id, agentId, role, reason: 'GRANT_REPO_UNAVAILABLE', result: 'denied' });
      return errorResult('TRUST_GRANT_DENIED', 'GRANT_REPO_UNAVAILABLE');
    }
    trustFacts = {
      projectId: project.id,
      workspaceRealPath: repo.workspaceRealPath,
      branch: repo.branch,
      head: repo.head,
      agentId,
      role,
      operation: 'agent.run',
      scope,
      cwd: cwdRelative,
      timeoutSec,
      policyVersion: policy.version,
      agentFingerprint: grantBinding.agentFingerprint,
      routingFingerprint: grantBinding.routingFingerprint,
      routingPolicyVersion: grantBinding.routingPolicyVersion,
      protectedWriteMatcher: (rel) => isProtectedWriteRelative(project, rel)
    };
    let verified;
    try {
      verified = TRUST_GRANTS.verify(grantId, trustFacts);
    } catch (error) {
      verified = { ok: false, reason: `GRANT_VERIFY_FAILED:${error.code || error.message}` };
    }
    if (!verified.ok) {
      audit.record({
        event: 'trust_grant.denied',
        grantId,
        projectId: project.id,
        agentId,
        role,
        scope,
        reason: verified.reason,
        result: 'denied'
      });
      return errorResult('TRUST_GRANT_DENIED', verified.reason);
    }
    trustGrant = verified.grant;
  }

  if (!args.approval_id && !grantId) {
    const repo = gitIdentity(project);
    const capability = classifyCapability(ctx.tool, { role });
    return requireApproval(ctx, {
      tool: ctx.tool,
      args: approvalPayload.args,
      operation: 'agent_run',
      target,
      summary: `${agentId} (${role}) in ${project.id}@${cwdRelative}${scope.length ? ` scope=${scope.join(',')}` : ''}${taskTitle ? ` title=${taskTitle}` : ''}`,
      preview: `AGENT: ${agentId}\nROLE: ${role}${taskTitle ? `\nTITLE: ${taskTitle}` : ''}\nCWD: ${cwdRelative}\nSCOPE: ${scope.length ? scope.join(', ') : '(read-only, no writes)'}\n\nPROMPT (complete):\n${prompt}`,
      context: {
        project: project.id,
        agentId,
        role,
        branch: repo?.branch || null,
        head: repo?.head || null,
        requestedScope: role === 'writer' ? scope : [`cwd:${cwdRelative}`],
        whyApprovalRequired: capability.explanation,
        trustGrant: role === 'writer'
          ? {
              applicable: Boolean(repo),
              status: repo ? 'eligible_if_owner_creates_grant' : 'unavailable_non_git_repo',
              reason: repo
                ? 'Owner may mint a branch/HEAD/scope-bound Writer Trust Grant locally via gateway/trust-grant.mjs.'
                : 'Workspace is not a Git repository; branch/HEAD-bound Writer Trust Grants require a Git repository.'
            }
          : {
              applicable: false,
              status: 'disabled_for_read_only',
              reason: 'read_only Trust Grants are disabled until OS-enforced write/shell confinement exists for external CLI agents.'
            }
      }
    });
  }

  // Cheap non-consuming check before the O(files) workspace snapshot. A bogus,
  // expired or replayed approval is rejected without walking the workspace.
  if (!grantId) {
    const preview = approvals.validate(args.approval_id, hash, { target });
    if (!preview.ok) {
      audit.record({
        event: 'approval.decision',
        tool: ctx.tool,
        sessionId: ctx.sessionId,
        requestId: ctx.requestId,
        approvalId: args.approval_id,
        decision: preview.reason,
        result: 'blocked'
      });
      return errorResult(preview.reason, 'approval');
    }
  }

  const jobId = randomUUID();
  let lockHeld = false;
  if (role === 'writer') {
    const lock = LOCKS.acquire({ projectId: project.id, jobId, agentId, scope, pid: process.pid });
    if (!lock.ok) {
      audit.record({
        event: 'agent.lock_conflict',
        projectId: project.id,
        agentId,
        jobId,
        scope,
        conflictJobId: lock.conflict?.jobId || null,
        result: 'blocked'
      });
      return errorResult('WRITER_LOCK_CONFLICT', `scope held by job ${lock.conflict?.jobId || 'unknown'}`);
    }
    lockHeld = true;
    audit.record({ event: 'agent.lock_acquired', projectId: project.id, agentId, jobId, scope, result: 'ok' });
  }

  // Snapshot before consuming the single-use approval. The scan can fail or take
  // time; doing it first means a failure leaves the approval approved instead of
  // burning it with no job (the 2026-11-18 incident did exactly that when the
  // scan walked ~97k venv/clients files and the caller timed out). Writers hold
  // the lock across the scan so a competing final write is not blamed on this job.
  let preparedManifest;
  try {
    preparedManifest = snapshotWorkspace(project, { skipDirs: SNAPSHOT_SKIP_DIRS });
  } catch (error) {
    if (lockHeld) { try { LOCKS.release(project.id, jobId); } catch { /* noop */ } }
    audit.record({
      event: 'agent.snapshot_failed',
      projectId: project.id,
      agentId,
      error: String(error.message || error).slice(0, 300),
      result: 'refused'
    });
    return errorResult('SNAPSHOT_FAILED', String(error.message || error));
  }

  let authorization = 'approval';
  if (grantId) {
    // Refuse to start if the granted scope already contains a hard-denied file
    // (for example a previously created nested .claude/config path). The job
    // would otherwise run with that authority present even before any change.
    const existingHardDenied = [...preparedManifest.manifest.keys()]
      .filter((rel) => isInScope(rel, scope) && isGrantHardDenied(rel, { workspaceRealPath: project.workspace }));
    if (existingHardDenied.length > 0) {
      if (lockHeld) { try { LOCKS.release(project.id, jobId); } catch { /* noop */ } }
      audit.record({
        event: 'trust_grant.denied',
        grantId,
        projectId: project.id,
        agentId,
        role,
        scope,
        reason: 'GRANT_SCOPE_HARD_DENIED',
        existingHardDenied: existingHardDenied.slice(0, 50),
        result: 'denied'
      });
      return errorResult('TRUST_GRANT_DENIED', 'GRANT_SCOPE_HARD_DENIED');
    }
    // Re-read branch/HEAD and agent/routing bindings immediately before the
    // consuming use. The snapshot can take seconds; a checkout/commit, registry
    // edit or routing edit during it must not be authorized by stale facts.
    const fresh = gitIdentity(project);
    if (!fresh) {
      if (lockHeld) { try { LOCKS.release(project.id, jobId); } catch { /* noop */ } }
      audit.record({ event: 'trust_grant.denied', grantId, projectId: project.id, agentId, role, reason: 'GRANT_REPO_UNAVAILABLE', result: 'denied' });
      return errorResult('TRUST_GRANT_DENIED', 'GRANT_REPO_UNAVAILABLE');
    }
    grantBinding = currentGrantBinding(agentId, role);
    if (!grantBinding.ok) {
      if (lockHeld) { try { LOCKS.release(project.id, jobId); } catch { /* noop */ } }
      audit.record({ event: 'trust_grant.denied', grantId, projectId: project.id, agentId, role, reason: grantBinding.reason, result: 'denied' });
      return errorResult('TRUST_GRANT_DENIED', grantBinding.reason);
    }
    trustFacts = {
      ...trustFacts,
      workspaceRealPath: fresh.workspaceRealPath,
      branch: fresh.branch,
      head: fresh.head,
      agentFingerprint: grantBinding.agentFingerprint,
      routingFingerprint: grantBinding.routingFingerprint,
      routingPolicyVersion: grantBinding.routingPolicyVersion,
      jobId
    };
    let used;
    try {
      used = await TRUST_GRANTS.use(grantId, trustFacts);
    } catch (error) {
      used = { ok: false, reason: `GRANT_USE_FAILED:${error.code || error.message}` };
    }
    if (!used.ok) {
      if (lockHeld) { try { LOCKS.release(project.id, jobId); } catch { /* noop */ } }
      audit.record({
        event: 'trust_grant.denied',
        grantId,
        projectId: project.id,
        agentId,
        role,
        scope,
        reason: used.reason,
        result: 'denied'
      });
      return errorResult('TRUST_GRANT_DENIED', used.reason);
    }
    trustGrant = used.grant;
    authorization = 'trust_grant';
    // The store already emitted the required trust_grant.used audit before the
    // use was consumed. Re-read the same facts once more at the spawn boundary.
    const spawnRepo = gitIdentity(project);
    const spawnBinding = currentGrantBinding(agentId, role);
    const drift = grantBindingDrift(trustGrant, spawnRepo, spawnBinding);
    if (drift) {
      if (lockHeld) { try { LOCKS.release(project.id, jobId); } catch { /* noop */ } }
      audit.record({
        event: 'trust_grant.denied',
        grantId,
        projectId: project.id,
        agentId,
        role,
        scope,
        reason: drift,
        consumed: true,
        result: 'denied'
      });
      return errorResult('TRUST_GRANT_DENIED', drift);
    }
  } else {
    const decision = consumeApproval(ctx, args.approval_id, hash, target);
    if (!decision.ok) {
      if (lockHeld) { try { LOCKS.release(project.id, jobId); } catch { /* noop */ } }
      return errorResult(decision.reason, 'approval');
    }
  }

  try {
    const job = spawnAgentJob({
      jobId,
      project,
      agentId,
      taskId,
      taskTitle,
      prompt,
      cwd: cwdResolved.realPath,
      role,
      scope,
      approvalId: args.approval_id || null,
      trustGrantId: trustGrant?.grantId || null,
      authorization,
      plan,
      timeoutMs: plan.timeoutMs,
      ctx,
      manifest: preparedManifest
    });
    return textResult({
      status: 'started',
      project: project.id,
      jobId: job.jobId,
      agentId,
      taskId,
      taskTitle,
      role,
      scope,
      cwd: cwdRelative,
      approvalId: args.approval_id || null,
      authorization,
      trustGrantRef: trustGrant ? grantReference(trustGrant.grantId) : null,
      sessionId: sessionOf(ctx),
      lifecycle: 'running',
      // Chat_GPT decides whether to wait. jobs.wait is optional and bounded.
      poll: 'jobs.wait',
      alternatives: ['jobs.wait', 'jobs.get_result', 'workspace.job_status'],
      resultPlan: {
        waitTool: 'jobs.wait',
        resultTool: 'jobs.get_result',
        ackTool: 'jobs.ack_result',
        note: 'Call jobs.wait or jobs.get_result before reporting the task as finished. Acknowledge only after the user has seen the result.'
      }
    }, { readOnly: false });
  } catch (error) {
    if (role === 'writer') {
      try { LOCKS.release(project.id, jobId); } catch { /* noop */ }
    }
    audit.record({ event: 'agent.start_failed', projectId: project.id, agentId, jobId, error: String(error.message || error).slice(0, 300) });
    return errorResult('AGENT_START_FAILED', String(error.message || error));
  }
}

async function toolAgentCancel(ctx, args) {
  const project = projectFromArgs(args);
  const job = loadJob(args.jobId, project.id);
  if (!job || job.projectId !== project.id || job.kind !== 'agent') {
    return errorResult('AGENT_JOB_NOT_FOUND', args.jobId);
  }
  if (!ACTIVE_STATUSES.has(job.status)) {
    return errorResult('JOB_NOT_RUNNING', job.status);
  }
  const session = authorizeSession(ctx, job, args, {
    operation: 'agent_cancel_cross_session',
    target: `${project.id}:${job.jobId}`
  });
  if (!session.ok) return session.result;
  STORE.update(job.jobId, project.id, {
    cancelled: true,
    cancelRequestedAt: new Date().toISOString()
  });
  // Kill the agent process tree (not the runner) so the runner observes the exit
  // and writes exit.json. The monitor then finalizes as `cancelled`, and only
  // there is the writer lock released, so a second writer cannot start while the
  // cancelled child may still be writing.
  let runner = STORE.readRunner(job.jobId, project.id);
  // The runner may still be starting; give it a moment to publish the agent pid
  // instead of killing the runner itself (which would lose the exit metadata).
  const deadline = Date.now() + 3000;
  while (!(runner && Number.isInteger(runner.agentPid) && runner.agentPid > 0) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    runner = STORE.readRunner(job.jobId, project.id);
  }
  const targetPid = (runner && Number.isInteger(runner.agentPid) && runner.agentPid > 0)
    ? runner.agentPid
    : (job.runnerPid || job.pid);
  killTree(targetPid);
  audit.record({
    event: 'agent.cancel_requested',
    jobId: job.jobId,
    projectId: project.id,
    agentId: job.agentId,
    pid: targetPid,
    result: 'cancelling'
  });
  return textResult({ status: 'cancelling', jobId: job.jobId, project: project.id, agentId: job.agentId });
}

// ---------------------------------------------------------------------------
// Auto Job Relay tools (jobs.*)
//
// Delivery is on demand: nothing here can write into a ChatGPT conversation.
// jobs.wait is the only blocking surface and it is always bounded and optional.

function jobSummary(job) {
  return {
    jobId: job.jobId,
    projectId: job.projectId,
    kind: job.kind || 'command',
    agentId: job.agentId || null,
    taskId: job.taskId || null,
    taskTitle: job.taskTitle || null,
    role: job.role || null,
    authorization: job.authorization || 'approval',
    trustGrantRef: job.trustGrantRef || null,
    status: job.status,
    lifecycle: lifecycleOf(job),
    resultAvailable: Boolean(job.result && job.result.state),
    resultState: (job.result && job.result.state) || null,
    resultId: (job.result && job.result.resultId) || job.resultId || null,
    retrievedAt: (job.result && job.result.retrievedAt) || null,
    acknowledgedAt: (job.result && job.result.acknowledgedAt) || null,
    terminal: TERMINAL_STATUSES.has(job.status) || ['passed', 'failed'].includes(job.status),
    exitCode: job.exitCode ?? null,
    error: job.error || null,
    scopeViolation: job.scopeViolation || null,
    sensitiveOutput: job.sensitiveOutput || false,
    truncated: Boolean(job.truncated),
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    durationMs: job.durationMs ?? null,
    stdoutBytes: job.stdoutBytes ?? null,
    stderrBytes: job.stderrBytes ?? null,
    sessionId: job.hostSessionId || 'local-session',
    sessionSource: job.sessionSource || 'host'
  };
}

function toolJobsList(ctx, args) {
  const project = projectFromArgs(args);
  const scope = args.scope === 'project' ? 'project' : 'session';
  const limit = Math.max(1, Math.min(Number(args.limit) || 20, 50));
  let records = STORE.list([project.id]).filter((job) => job.projectId === project.id);
  if (scope === 'session') records = records.filter((job) => sameSession(job, ctx));
  if (typeof args.agentId === 'string' && args.agentId) {
    records = records.filter((job) => job.agentId === args.agentId);
  }
  if (typeof args.status === 'string' && args.status) {
    if (args.status === 'succeeded') {
      records = records.filter((job) => job.status === 'completed' || job.status === 'passed');
    } else {
      records = records.filter((job) => job.status === args.status);
    }
  }
  const pendingResults = records.filter((job) => job.result && job.result.state && job.result.state !== 'acknowledged').length;
  if (typeof args.resultState === 'string' && args.resultState) {
    records = records.filter((job) => (job.result && job.result.state) === args.resultState);
  }
  if (args.unacknowledged === true) {
    records = records.filter((job) => (TERMINAL_STATUSES.has(job.status) || ['passed', 'failed'].includes(job.status))
      && job.result && job.result.state && job.result.state !== 'acknowledged');
  }
  const items = records.slice(0, limit).map(jobSummary);
  audit.record({
    event: 'tool.invoked',
    tool: ctx.tool,
    sessionId: ctx.sessionId,
    requestId: ctx.requestId,
    projectId: project.id,
    scope,
    count: items.length,
    result: 'ok'
  });
  return textResult({
    status: 'ok',
    project: project.id,
    scope,
    sessionId: sessionOf(ctx),
    count: items.length,
    pendingResults,
    truncated: records.length > items.length,
    jobs: items
  });
}

function resultChunk(job, stream, { offsetBytes = 0, maxBytes = 0 } = {}) {
  const chunk = STORE.readStream(job.jobId, job.projectId, stream, { offsetBytes, maxBytes });
  if (!chunk.ok) return { stream, available: false, reason: chunk.reason };
  return {
    stream,
    available: true,
    content: chunk.content,
    sha256: chunk.sha256,
    totalBytes: chunk.totalBytes,
    offsetBytes: chunk.offsetBytes,
    returnedBytes: chunk.returnedBytes,
    eof: chunk.eof
  };
}

function deliveryPayload(job, { stream = 'stdout', offsetBytes = 0, maxBytes = 0 } = {}) {
  const result = STORE.getResult(job.jobId, job.projectId);
  const withheld = Boolean(job.sensitiveOutput);
  const streams = [];
  if (!withheld) {
    const wanted = stream === 'both' ? ['stdout', 'stderr'] : [stream === 'stderr' ? 'stderr' : 'stdout'];
    for (const name of wanted) streams.push(resultChunk(job, name, { offsetBytes, maxBytes }));
  }
  return {
    status: 'ok',
    job: jobSummary(job),
    resultId: result ? result.resultId : null,
    resultAvailable: Boolean(result),
    artifacts: result
      ? { withheld: result.artifacts.withheld, truncated: result.artifacts.truncated, stdout: result.artifacts.stdout, stderr: result.artifacts.stderr }
      : { withheld, truncated: Boolean(job.truncated), stdout: null, stderr: null },
    delivery: result ? result.delivery : null,
    streams,
    next: result
      ? {
          resultTool: 'jobs.get_result',
          ackTool: !result.delivery?.acknowledgedAt ? 'jobs.ack_result' : null,
          note: 'Present the result to the user before acknowledging. Retrieval is not acknowledgement.'
        }
      : { resultTool: null, ackTool: null, note: 'No result envelope is available for this job kind.' },
    deliveryNote: 'retrieved means the MCP host requested the bytes. It does not prove a human read them; jobs.ack_result records acknowledgement separately.'
  };
}

function recordRetrieval(job, projectId, session) {
  const envelope = STORE.markRetrieved(job.jobId, projectId, session);
  if (!envelope) return null;
  const state = job.result && job.result.state === 'acknowledged' ? 'acknowledged' : 'retrieved';
  STORE.update(job.jobId, projectId, {
    result: {
      ...(job.result || {}),
      state,
      resultId: (job.result && job.result.resultId) || envelope.resultId,
      retrievedAt: envelope.delivery.retrievedAt
    }
  });
  return envelope;
}

async function toolJobsWait(ctx, args) {
  const project = projectFromArgs(args);
  const job = loadJob(args.jobId, project.id);
  if (!job || (job.projectId && job.projectId !== project.id)) return errorResult('JOB_NOT_FOUND', args.jobId);
  const session = authorizeSession(ctx, job, args, { operation: 'job_wait_cross_session', target: `${project.id}:${job.jobId}` });
  if (!session.ok) return session.result;

  const waitMs = Math.max(1000, Math.min(Number(args.waitMs) || RELAY.waitDefaultMs, RELAY.waitMaxMs));
  const maxBytes = Math.max(0, Math.min(Number(args.inlineBytes) || RELAY.inlineBytes, LIMITS.maxReadBytes));
  const deadline = Date.now() + waitMs;
  let current = job;

  while (Date.now() < deadline) {
    current = STORE.get(args.jobId, project.id) || current;
    const paused = Date.now() >= deadline;
    if (TERMINAL_STATUSES.has(current.status) || ['passed', 'failed'].includes(current.status) || paused) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  const terminal = TERMINAL_STATUSES.has(current.status) || ['passed', 'failed'].includes(current.status);

  audit.record({
    event: 'tool.invoked',
    tool: ctx.tool,
    sessionId: ctx.sessionId,
    requestId: ctx.requestId,
    jobId: current.jobId,
    waitedMs: waitMs - Math.max(0, deadline - Date.now()),
    terminal,
    result: 'ok'
  });

  if (!terminal) {
    return textResult({
      status: 'still_running',
      job: jobSummary(current),
      waitedMs: waitMs,
      retryAfterMs: 2000,
      next: { waitTool: 'jobs.wait', resultTool: 'jobs.get_result', note: 'Call jobs.wait again or jobs.get_result later; do not report completion yet.' },
      hostTimeoutHint: `Do not wait longer than ${RELAY.waitMaxMs} ms in one tool call. Call jobs.wait again, or use a scheduled follow-up, or jobs.get_result later.`
    });
  }

  // A terminal agent job must have a collected result envelope. Do not report an
  // empty completed result as success; get_result already fails closed here.
  if (current.kind === 'agent' && !STORE.getResult(current.jobId, project.id)) {
    return errorResult('RESULT_NOT_AVAILABLE', current.status);
  }

  recordRetrieval(current, project.id, sessionOf(ctx));
  const payload = deliveryPayload(current, { stream: args.stream, offsetBytes: args.offsetBytes, maxBytes });
  return textResult({ ...payload, waitedMs: waitMs });
}

function toolJobsGetResult(ctx, args) {
  const project = projectFromArgs(args);
  const job = loadJob(args.jobId, project.id);
  if (!job || (job.projectId && job.projectId !== project.id)) return errorResult('JOB_NOT_FOUND', args.jobId);
  const session = authorizeSession(ctx, job, args, { operation: 'result_cross_session', target: `${project.id}:${job.jobId}` });
  if (!session.ok) return session.result;
  if (ACTIVE_STATUSES.has(job.status)) return errorResult('RESULT_NOT_AVAILABLE', job.status);

  const result = STORE.getResult(job.jobId, project.id);
  if (!result) return errorResult('RESULT_NOT_AVAILABLE', job.status);
  recordRetrieval(job, project.id, sessionOf(ctx));
  const refreshed = STORE.get(job.jobId, project.id) || job;
  const payload = deliveryPayload(refreshed, {
    stream: args.stream,
    offsetBytes: Math.max(0, Number(args.offsetBytes) || 0),
    maxBytes: Math.max(0, Math.min(Number(args.maxBytes) || RELAY.inlineBytes, LIMITS.maxReadBytes))
  });
  audit.record({
    event: 'result.retrieved',
    jobId: job.jobId,
    projectId: project.id,
    sessionId: ctx.sessionId,
    stream: args.stream || 'stdout',
    result: 'ok'
  });
  return textResult(payload);
}

function toolJobsAckResult(ctx, args) {
  const project = projectFromArgs(args);
  const job = loadJob(args.jobId, project.id);
  if (!job || (job.projectId && job.projectId !== project.id)) return errorResult('JOB_NOT_FOUND', args.jobId);
  const session = authorizeSession(ctx, job, args, { operation: 'result_ack_cross_session', target: `${project.id}:${job.jobId}` });
  if (!session.ok) return session.result;
  if (ACTIVE_STATUSES.has(job.status)) return errorResult('RESULT_NOT_AVAILABLE', job.status);

  const existing = STORE.getResult(job.jobId, project.id);
  if (!existing) return errorResult('RESULT_NOT_AVAILABLE', job.status);

  // Never acknowledge an unread result. Retrieval via jobs.wait or jobs.get_result
  // must happen before acknowledgement.
  if (!existing.delivery?.retrievedAt && !existing.delivery?.acknowledgedAt) {
    audit.record({
      event: 'result.ack_denied',
      jobId: job.jobId,
      projectId: project.id,
      sessionId: ctx.sessionId,
      reason: 'RESULT_NOT_RETRIEVED'
    });
    return errorResult('RESULT_NOT_RETRIEVED', 'Retrieve the result with jobs.wait or jobs.get_result before acknowledging.');
  }

  // Idempotent: if already acknowledged, preserve the original timestamp and note.
  if (existing.delivery?.acknowledgedAt) {
    audit.record({
      event: 'result.acknowledged',
      jobId: job.jobId,
      projectId: project.id,
      sessionId: ctx.sessionId,
      duplicate: true,
      result: 'ok'
    });
    const refreshed = STORE.get(job.jobId, project.id) || job;
    return textResult({
      status: 'acknowledged',
      alreadyAcknowledged: true,
      job: jobSummary(refreshed),
      acknowledgedAt: existing.delivery.acknowledgedAt,
      note: 'acknowledged means a caller declared the user has seen the result. It is recorded, never inferred.'
    });
  }

  const result = STORE.markAcknowledged(job.jobId, project.id, sessionOf(ctx));
  if (!result) return errorResult('RESULT_NOT_AVAILABLE', job.status);
  STORE.update(job.jobId, project.id, {
    result: {
      ...(job.result || {}),
      state: 'acknowledged',
      resultId: (job.result && job.result.resultId) || result.resultId,
      acknowledgedAt: result.delivery.acknowledgedAt,
      acknowledgementNote: typeof args.note === 'string' ? args.note.slice(0, 300) : null
    }
  });
  audit.record({
    event: 'result.acknowledged',
    jobId: job.jobId,
    projectId: project.id,
    sessionId: ctx.sessionId,
    duplicate: false,
    result: 'ok'
  });
  const refreshed = STORE.get(job.jobId, project.id) || job;
  return textResult({
    status: 'acknowledged',
    alreadyAcknowledged: false,
    job: jobSummary(refreshed),
    acknowledgedAt: result.delivery.acknowledgedAt,
    note: 'acknowledged means a caller declared the user has seen the result. It is recorded, never inferred.'
  });
}

// ---------------------------------------------------------------------------
// Background monitor

const monitor = createMonitor({
  store: STORE,
  projects: PROJECTS,
  audit,
  onFinalize: finalizeAgentJob,
  onInterrupt: interruptAgentJob,
  onReconcile: reconcileInterruptedJob,
  intervalMs: RELAY.monitorIntervalMs,
  staleMs: RELAY.heartbeatStaleMs,
  queuedGraceMs: RELAY.queuedGraceMs,
  log: (message) => audit.record({ event: 'monitor.log', message: String(message).slice(0, 300) })
});

const agentMonitor = createAgentMonitorManager({
  sessionId: INSTANCE_ID,
  stateDir: STATE_DIR,
  scriptPath: MONITOR.scriptPath,
  launcherPath: MONITOR.launcherPath,
  artifactRoot: path.join(STORE.artifactsRoot, DEFAULT_PROJECT),
  agents: MONITOR.agents,
  idleGraceMs: MONITOR.idleGraceMs,
  pollSeconds: MONITOR.pollSeconds,
  maxRelaunchAttempts: MONITOR.maxRelaunchAttempts,
  enabled: MONITOR.enabled,
  disabledReason: MONITOR.disabledReason || null,
  adapter: createWindowsMonitorAdapter(),
  store: STORE,
  projectIds: () => [...PROJECTS.keys()],
  audit: (entry) => audit.record(entry)
});
if (MONITOR.disabledReason) {
  audit.record({ event: 'monitor.disabled', reason: MONITOR.disabledReason });
}

async function dispatch(ctx) {
  switch (ctx.tool) {
    case 'dwb_broker_status': return toolBrokerStatus(ctx);
    case 'dwb_session_status': return toolSessionStatus(ctx);
    case 'workspace.inspect': return toolInspect(ctx, ctx.args);
    case 'workspace.read_file': return toolReadFile(ctx, ctx.args);
    case 'workspace.search': return toolSearch(ctx, ctx.args);
    case 'workspace.diff': return toolDiff(ctx);
    case 'workspace.job_status': return toolJobStatus(ctx, ctx.args);
    case 'workspace.get_artifact': return toolGetArtifact(ctx, ctx.args);
    case 'workspace.apply_patch': return toolApplyPatch(ctx, ctx.args);
    case 'workspace.run_tests': return toolRunTests(ctx, ctx.args);
    case 'workspace.run_command': return toolRunCommand(ctx, ctx.args);
    case 'agent.list': return toolAgentList(ctx);
    case 'agent.run': return toolAgentRun(ctx, ctx.args);
    case 'agent.cancel': return toolAgentCancel(ctx, ctx.args);
    case 'jobs.list': return toolJobsList(ctx, ctx.args);
    case 'jobs.wait': return toolJobsWait(ctx, ctx.args);
    case 'jobs.get_result': return toolJobsGetResult(ctx, ctx.args);
    case 'jobs.ack_result': return toolJobsAckResult(ctx, ctx.args);
    default: return errorResult('TOOL_NOT_ALLOWED', String(ctx.tool));
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC / MCP server loop

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(message) {
  const classified = classifyJsonRpcMessage(message);
  if (classified.kind === 'invalid') return;

  if (classified.kind === 'notification') {
    const sessionId = classified.params?._meta?.['openai/session'] || classified.params?._meta?.sessionId || null;
    CATALOG.handleNotification(classified.method, classified.params, { sessionId });
    return;
  }

  const { id, method, params } = classified;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => send({ jsonrpc: '2.0', id, error: { code, message: text } });

  if (method === 'initialize') {
    const init = CATALOG.recordInitialize({
      requestedProtocolVersion: params?.protocolVersion || '2025-06-18',
      sessionId: params?._meta?.['openai/session'] || params?._meta?.sessionId || null
    });
    return reply({
      protocolVersion: init.protocolVersion,
      capabilities: init.capabilities,
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS
    });
  }

  if (method === 'ping') return reply({});

  if (method === 'tools/list') {
    const sessionId = params?._meta?.['openai/session'] || params?._meta?.sessionId || null;
    return reply({ tools: CATALOG.listTools({ sessionId }) });
  }

  if (method === 'tools/call') {
    const name = params?.name;
    if (!CATALOG.hasTool(name)) {
      audit.record({ event: 'tool.denied', tool: String(name), reason: 'TOOL_NOT_ALLOWED', result: 'denied' });
      return fail(-32601, `Tool not allowed: ${name}`);
    }
    const capability = classifyCapability(name, { role: params?.arguments?.role });
    if (!capability.allowed && capability.reasonCode === 'CAPABILITY_UNKNOWN') {
      audit.record({ event: 'tool.denied', tool: String(name), reason: 'CAPABILITY_UNKNOWN', result: 'denied' });
      return fail(-32601, `Capability denied: ${name}`);
    }
    const ctx = {
      tool: name,
      args: params?.arguments && typeof params.arguments === 'object' ? params.arguments : {},
      sessionId: params?._meta?.['openai/session'] || params?._meta?.sessionId || null,
      requestId: params?._meta?.['openai/request_id'] || null,
      rpcId: id
    };
    if (CATALOG.isCancelled(id)) {
      CATALOG.clearCancelled(id);
      audit.record({ event: 'tool.cancelled', tool: name, sessionId: ctx.sessionId, rpcId: String(id), result: 'cancelled' });
      return fail(-32800, 'Request cancelled');
    }
    CATALOG.recordToolCall(name, { sessionId: sessionOf(ctx) });
    try {
      const result = await dispatch(ctx);
      if (result?.isError && ['PATH_OUTSIDE_WORKSPACE', 'PATH_TRAVERSAL_SEGMENT', 'PATH_REPARSE_ESCAPE', 'PATH_UNC_DENIED', 'PATH_DEVICE_NAMESPACE', 'PROJECT_NOT_FOUND', 'PROJECT_DISABLED'].includes(result?.structuredContent?.code)) {
        recordIsolationViolation(result.structuredContent.code, {
          tool: name,
          projectId: ctx.args?.project || DEFAULT_PROJECT,
          sessionId: sessionOf(ctx)
        });
      }
      const { _readOnly, ...payload } = result;
      return reply(payload);
    } catch (error) {
      if (error && ['PROJECT_NOT_FOUND', 'PROJECT_DISABLED'].includes(error.code)) {
        recordIsolationViolation(error.code, { tool: name, projectId: String(error.detail || ''), sessionId: sessionOf(ctx) });
        const { _readOnly, ...payload } = errorResult(error.code, String(error.detail || ''));
        return reply(payload);
      }
      audit.record({ event: 'tool.error', tool: name, sessionId: ctx.sessionId, error: String(error.message || error).slice(0, 300), result: 'error' });
      return reply({
        content: [{ type: 'text', text: JSON.stringify({ status: 'error', code: 'INTERNAL_ERROR' }) }],
        structuredContent: { status: 'error', code: 'INTERNAL_ERROR' },
        isError: true
      });
    }
  }

  if (method === 'resources/list') return reply({ resources: [] });
  if (method === 'prompts/list') return reply({ prompts: [] });

  return fail(-32601, `Method not found: ${method}`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    const list = Array.isArray(message) ? message : [message];
    for (const item of list) {
      handle(item).catch((error) => {
        audit.record({ event: 'server.error', error: String(error.message || error).slice(0, 300) });
      });
    }
  }
});

let shuttingDown = false;
async function shutdownGateway(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await agentMonitor.shutdown(); } catch { /* never block shutdown */ }
  try { monitor.stop(); } catch { /* noop */ }
  audit.record({ event: 'server.shutdown', reason, monitor: agentMonitor.stats() });
}

process.stdin.on('end', async () => { await shutdownGateway('stdin_end'); process.exit(0); });

process.on('SIGINT', () => { shutdownGateway('sigint').finally(() => process.exit(0)); });
process.on('SIGTERM', () => { shutdownGateway('sigterm').finally(() => process.exit(0)); });
process.on('exit', () => {
  try { agentMonitor.shutdownSync(); } catch { /* noop */ }
  try { monitor.stop(); } catch { /* noop */ }
});

// Adopt (never kill) jobs left by a previous instance, then start observing.
const adopted = adoptJobsOnStartup();
monitor.start();
try {
  agentMonitor.start();
} catch (error) {
  audit.record({ event: 'monitor.start_failed', error: String(error.message || error).slice(0, 300) });
}

audit.record({
  event: 'server.started',
  defaultProject: DEFAULT_PROJECT,
  projects: [...PROJECTS.values()].filter((project) => project.enabled).map((project) => project.id),
  policyVersion: policy.version,
  serverVersion: SERVER_INFO.version,
  exposedTools: [...TOOL_NAMES],
  monitorInstanceId: INSTANCE_ID,
  adoptedJobs: adopted.length,
  relay: { waitDefaultMs: RELAY.waitDefaultMs, waitMaxMs: RELAY.waitMaxMs, heartbeatStaleMs: RELAY.heartbeatStaleMs },
  pid: process.pid
});
