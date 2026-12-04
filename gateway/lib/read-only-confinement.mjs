// Approval V2: Deny-by-default Read-Only Confinement & Capability Classifier.
//
// Security principle:
//   - Deny by default: any unknown tool, command, or operation is rejected.
//   - Never trust agent prompts, tool descriptions, or self-declared roles.
//   - A capability is classified as CONFINED_READ_ONLY ONLY when the gateway
//     itself enforces read-only boundaries (canonical path resolution via
//     resolveInside, symlink/reparse rejection, project-root confinement,
//     deny-glob enforcement, session-identity enforcement, fixed-arg no-shell
//     command plans, and audit logging).
//   - External CLI agents (agent.run with role: 'read_only') CANNOT be OS-confined
//     against writes or arbitrary execution on Windows, so they are NEVER
//     classified as automatically trusted read-only. They remain approval-gated.
//   - Policy is configurable and reversible via policy.readOnlyConfinement,
//     environment kill switch (CHATHAND_CONFINED_READ_ONLY=0 / CHATHAND_AUTO_APPROVE=0),
//     or local kill file (<stateDir>/auto-approve.kill).

import fs from 'node:fs';
import path from 'node:path';
import { isInside } from './paths.mjs';

export const CONFINEMENT_CLASS = Object.freeze({
  CONFINED_READ_ONLY: 'CONFINED_READ_ONLY',
  SCOPED_WRITE: 'SCOPED_WRITE',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  PRIVILEGED: 'PRIVILEGED',
  DENIED: 'DENIED'
});

// Only exact fixed-argument, no-shell, read-only inspection commands may execute
// under confined read-only policy without repeated manual approval.
export const CONFINED_READ_ONLY_COMMANDS = Object.freeze(new Set([
  'git_status',
  'git_diff_stat'
]));

// Explicit deny-by-default capability registry for the Chat_HAND control plane.
// Any tool name absent from this table fails closed as CAPABILITY_UNKNOWN.
export const CAPABILITY_MATRIX = Object.freeze({
  dwb_broker_status: Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'in_process_status_and_loopback_health_only',
    allowsAutoReadOnly: true,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  dwb_session_status: Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'in_process_session_metadata_only',
    allowsAutoReadOnly: true,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'workspace.inspect': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'canonical_root_resolveInside_no_symlink_deny_globs',
    allowsAutoReadOnly: true,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'workspace.read_file': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'canonical_root_resolveInside_no_symlink_deny_globs_byte_cap',
    allowsAutoReadOnly: true,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'workspace.search': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'canonical_root_resolveInside_no_symlink_deny_globs_binary_skip',
    allowsAutoReadOnly: true,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'workspace.diff': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'fixed_arg_no_shell_git_read_only_canonical_root',
    allowsAutoReadOnly: true,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'workspace.job_status': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'project_and_session_scoped_metadata_read',
    allowsAutoReadOnly: true,
    crossSessionCapable: true,
    trustGrantApplicable: false
  }),
  'workspace.get_artifact': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'project_and_session_scoped_canonical_artifact_read_sensitive_withheld',
    allowsAutoReadOnly: true,
    crossSessionCapable: true,
    trustGrantApplicable: false
  }),
  'agent.list': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'in_process_allowlisted_agent_version_probe_and_routing_status',
    allowsAutoReadOnly: true,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'jobs.list': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'project_scoped_session_default_job_metadata_list',
    allowsAutoReadOnly: true,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'jobs.wait': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'project_and_session_scoped_bounded_wait',
    allowsAutoReadOnly: true,
    crossSessionCapable: true,
    trustGrantApplicable: false
  }),
  'jobs.get_result': Object.freeze({
    classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
    enforcedBoundary: 'project_and_session_scoped_result_read_sensitive_withheld',
    allowsAutoReadOnly: true,
    crossSessionCapable: true,
    trustGrantApplicable: false
  }),
  'workspace.run_command': Object.freeze({
    classification: CONFINEMENT_CLASS.APPROVAL_REQUIRED,
    enforcedBoundary: 'allowlisted_fixed_arg_no_shell_checked_per_command',
    allowsAutoReadOnly: false, // conditionally elevated ONLY for CONFINED_READ_ONLY_COMMANDS
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'workspace.apply_patch': Object.freeze({
    classification: CONFINEMENT_CLASS.SCOPED_WRITE,
    enforcedBoundary: 'precondition_sha256_canonical_path_hard_deny_approval_or_tier2_lease',
    allowsAutoReadOnly: false,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'workspace.run_tests': Object.freeze({
    classification: CONFINEMENT_CLASS.APPROVAL_REQUIRED,
    enforcedBoundary: 'executes_repository_code_requires_explicit_approval',
    allowsAutoReadOnly: false,
    crossSessionCapable: false,
    trustGrantApplicable: false
  }),
  'agent.run': Object.freeze({
    classification: CONFINEMENT_CLASS.APPROVAL_REQUIRED,
    enforcedBoundary: 'external_cli_process_requires_approval_or_writer_trust_grant',
    allowsAutoReadOnly: false,
    crossSessionCapable: false,
    trustGrantApplicable: true
  }),
  'agent.cancel': Object.freeze({
    classification: CONFINEMENT_CLASS.APPROVAL_REQUIRED,
    enforcedBoundary: 'same_session_cancel_or_cross_session_approval',
    allowsAutoReadOnly: false,
    crossSessionCapable: true,
    trustGrantApplicable: false
  }),
  'jobs.ack_result': Object.freeze({
    classification: CONFINEMENT_CLASS.APPROVAL_REQUIRED,
    enforcedBoundary: 'same_session_delivery_ack_or_cross_session_approval',
    allowsAutoReadOnly: false,
    crossSessionCapable: true,
    trustGrantApplicable: false
  })
});

function sameStringArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Resolve reversible confinement configuration from policy, local kill switch,
 * and environment. Any kill switch disables automatic read-only command execution
 * immediately without restarting the host or changing code.
 */
export function readConfinementConfig(stateDir, policy = {}, env = process.env) {
  const envDisabled = env.CHATHAND_CONFINED_READ_ONLY === '0'
    || env.CHATHAND_AUTO_APPROVE === '0';
  const killFile = stateDir ? path.join(stateDir, 'auto-approve.kill') : null;
  const killSwitchFile = Boolean(killFile && fs.existsSync(killFile));
  const policyBlock = policy.readOnlyConfinement || {};
  const policyDisabled = policyBlock.enabled === false;
  const autoCommandsConfigured = policyBlock.autoAllowConfinedReadCommands !== false;

  // Respect explicit manual mode override in auto-approve.json so existing
  // ALAP manual mode remains authoritative and reversible.
  let explicitManualOverride = false;
  if (stateDir) {
    const modeFile = path.join(stateDir, 'auto-approve.json');
    if (fs.existsSync(modeFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(modeFile, 'utf8'));
        if (parsed && parsed.mode === 'manual') explicitManualOverride = true;
      } catch {
        explicitManualOverride = true; // corrupt config fails closed to manual
      }
    }
  }

  const enabled = !envDisabled && !killSwitchFile && !policyDisabled;
  const autoAllowConfinedReadCommands = enabled && autoCommandsConfigured && !explicitManualOverride;

  let disabledReason = null;
  if (envDisabled) disabledReason = 'DISABLED_BY_ENV_KILL_SWITCH';
  else if (killSwitchFile) disabledReason = 'DISABLED_BY_KILL_SWITCH_FILE';
  else if (policyDisabled) disabledReason = 'DISABLED_BY_POLICY';
  else if (explicitManualOverride) disabledReason = 'EXPLICIT_MANUAL_MODE_OVERRIDE';

  return {
    enabled,
    autoAllowConfinedReadCommands,
    explicitManualOverride,
    killSwitchActive: envDisabled || killSwitchFile,
    disabledReason,
    // External CLI processes cannot be OS-confined on Windows.
    externalAgentReadOnlyConfinementAvailable: false
  };
}

/**
 * Prove that a specific workspace.run_command invocation is genuinely confined
 * read-only before allowing it to execute without repeated manual approval.
 */
export function verifyConfinedReadOnlyCommand({
  project,
  commandId,
  definition,
  plan,
  extraArgs = [],
  allowedExeRoots = [],
  confinementConfig
}) {
  if (!commandId || !CONFINED_READ_ONLY_COMMANDS.has(commandId)) {
    return { confined: false, reasonCode: 'COMMAND_NOT_IN_CONFINED_ALLOWLIST' };
  }
  if (!definition || definition.exposed !== true || definition.readOnly !== true) {
    return { confined: false, reasonCode: 'COMMAND_NOT_PROVEN_READ_ONLY' };
  }
  if (definition.allowExtraArgs === true) {
    return { confined: false, reasonCode: 'COMMAND_ACCEPTS_EXTRA_ARGS' };
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    return { confined: false, reasonCode: 'EXTRA_ARGS_REJECTED' };
  }
  if (!project || !project.allowedCommands?.has(commandId)) {
    return { confined: false, reasonCode: 'COMMAND_NOT_ALLOWED_FOR_PROJECT' };
  }
  if (!plan || plan.shell !== false) {
    return { confined: false, reasonCode: 'SHELL_EXECUTION_FORBIDDEN' };
  }
  if (!sameStringArray(plan.args, definition.args)) {
    return { confined: false, reasonCode: 'COMMAND_ARGS_DRIFT' };
  }
  if (!plan.command || typeof plan.command !== 'string') {
    return { confined: false, reasonCode: 'EXECUTABLE_MISSING' };
  }
  let realExe;
  try {
    realExe = fs.realpathSync.native(plan.command);
  } catch {
    return { confined: false, reasonCode: 'EXECUTABLE_UNRESOLVABLE' };
  }
  if (Array.isArray(allowedExeRoots) && allowedExeRoots.length > 0) {
    const insideAllowedRoot = allowedExeRoots.some((root) => isInside(root, realExe));
    if (!insideAllowedRoot) {
      return { confined: false, reasonCode: 'EXECUTABLE_OUTSIDE_ALLOWED_ROOTS' };
    }
  }
  let realWorkspace;
  try {
    realWorkspace = fs.realpathSync.native(project.workspace);
  } catch {
    return { confined: false, reasonCode: 'WORKSPACE_UNRESOLVABLE' };
  }
  if (!isInside(realWorkspace, project.workspace)) {
    return { confined: false, reasonCode: 'WORKSPACE_BOUNDARY_MISMATCH' };
  }
  if (!confinementConfig || !confinementConfig.autoAllowConfinedReadCommands) {
    return {
      confined: false,
      reasonCode: confinementConfig?.disabledReason || 'CONFINED_READ_ONLY_DISABLED'
    };
  }
  return {
    confined: true,
    reasonCode: 'CONFINED_READ_ONLY_COMMAND',
    executable: realExe,
    workspace: realWorkspace
  };
}

/**
 * Classify one capability request using deny-by-default rules.
 */
export function classifyCapability(toolName, context = {}) {
  const entry = CAPABILITY_MATRIX[toolName];
  if (!entry) {
    return {
      allowed: false,
      classification: CONFINEMENT_CLASS.DENIED,
      confinedReadOnly: false,
      requiresApproval: true,
      confinementAvailable: false,
      trustGrantApplicable: false,
      reasonCode: 'CAPABILITY_UNKNOWN',
      explanation: `Unknown capability "${String(toolName || '')}" is denied by default.`
    };
  }

  // Cross-session access ALWAYS requires explicit human approval regardless of tool.
  if (context.crossSession === true) {
    return {
      allowed: true,
      classification: CONFINEMENT_CLASS.PRIVILEGED,
      confinedReadOnly: false,
      requiresApproval: true,
      confinementAvailable: true,
      trustGrantApplicable: false,
      reasonCode: 'CROSS_SESSION_REQUIRES_APPROVAL',
      explanation: 'Cross-session access crosses session isolation boundaries and requires explicit local human approval.'
    };
  }

  if (toolName === 'agent.run') {
    const role = String(context.role || '');
    if (role === 'read_only') {
      return {
        allowed: true,
        classification: CONFINEMENT_CLASS.APPROVAL_REQUIRED,
        confinedReadOnly: false,
        requiresApproval: true,
        confinementAvailable: false,
        trustGrantApplicable: false,
        reasonCode: 'AGENT_READ_ONLY_CONFINEMENT_UNAVAILABLE',
        explanation: 'External CLI read_only agent runs cannot be OS-confined against writes or shell execution on Windows; explicit human approval is required.'
      };
    }
    if (role === 'writer') {
      return {
        allowed: true,
        classification: CONFINEMENT_CLASS.SCOPED_WRITE,
        confinedReadOnly: false,
        requiresApproval: true,
        confinementAvailable: false,
        trustGrantApplicable: true,
        reasonCode: 'WRITER_AGENT_REQUIRES_APPROVAL_OR_TRUST_GRANT',
        explanation: 'Writer agent launches require explicit local approval or a valid, branch/HEAD/scope-bound Writer Trust Grant.'
      };
    }
    return {
      allowed: false,
      classification: CONFINEMENT_CLASS.DENIED,
      confinedReadOnly: false,
      requiresApproval: true,
      confinementAvailable: false,
      trustGrantApplicable: false,
      reasonCode: 'ROLE_UNKNOWN',
      explanation: `Unknown agent role "${role}" is denied by default.`
    };
  }

  if (toolName === 'workspace.run_command') {
    if (context.commandVerification?.confined === true) {
      return {
        allowed: true,
        classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
        confinedReadOnly: true,
        requiresApproval: false,
        confinementAvailable: true,
        trustGrantApplicable: false,
        reasonCode: 'CONFINED_READ_ONLY_COMMAND',
        explanation: 'Allowlisted fixed-argument, no-shell read-only command verified inside canonical project root.'
      };
    }
    return {
      allowed: true,
      classification: CONFINEMENT_CLASS.APPROVAL_REQUIRED,
      confinedReadOnly: false,
      requiresApproval: true,
      confinementAvailable: false,
      trustGrantApplicable: false,
      reasonCode: context.commandVerification?.reasonCode || 'COMMAND_REQUIRES_APPROVAL',
      explanation: 'Command is not proven confined read-only or confinement auto-allow is disabled; explicit approval required.'
    };
  }

  if (entry.allowsAutoReadOnly) {
    return {
      allowed: true,
      classification: CONFINEMENT_CLASS.CONFINED_READ_ONLY,
      confinedReadOnly: true,
      requiresApproval: false,
      confinementAvailable: true,
      trustGrantApplicable: false,
      reasonCode: 'CONFINED_READ_ONLY_CAPABILITY',
      explanation: `Enforceably confined read-only capability (${entry.enforcedBoundary}).`
    };
  }

  return {
    allowed: true,
    classification: entry.classification,
    confinedReadOnly: false,
    requiresApproval: true,
    confinementAvailable: false,
    trustGrantApplicable: entry.trustGrantApplicable,
    reasonCode: 'OPERATION_REQUIRES_APPROVAL',
    explanation: `Operation requires explicit human approval (${entry.enforcedBoundary}).`
  };
}
