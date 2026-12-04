// Deterministic Auto Local Approve (ALAP) policy engine.
//
// This module is deliberately pure: it receives facts that the gateway has
// already resolved (canonical paths, exact executable plan, verified lease) and
// returns one of four decisions. It never reads caller-supplied paths, prompts
// or "agent metadata" as authorization evidence.
//
// Precedence: DENY > REQUIRE_LOCAL_APPROVAL > ALLOW_SCOPED > ALLOW_AUTO.
// Hard-deny rules are evaluated before any lease or allow rule.

import { hashPayload } from './audit.mjs';
import { isInScope } from './scope.mjs';

export const DECISION = Object.freeze({
  ALLOW_AUTO: 'ALLOW_AUTO',
  ALLOW_SCOPED: 'ALLOW_SCOPED',
  REQUIRE_LOCAL_APPROVAL: 'REQUIRE_LOCAL_APPROVAL',
  DENY: 'DENY'
});

export const MODES = Object.freeze(['manual', 'tier1', 'tier2']);

// Tier 1 is intentionally tiny and exact. Adding a command here is a security
// change, not a configuration tweak.
export const TIER1_COMMANDS = Object.freeze(new Set(['git_status', 'git_diff_stat']));

// Paths that must never be written through an auto-approved path, regardless of
// project profile or lease. These protect the approval/security mechanism and
// the test harness that proves it. Deny the whole directory: enumerating files
// is how the previous list missed projects/*.json and model-routing.verified.json.
const HARD_DENY_DIR = /^(?:gateway|scripts|\.github|\.git[^/]*|\.husky)(?:\/|$)/i;

export function isHardDeniedPath(relativePath) {
  const normalized = String(relativePath || '').replace(/\\/g, '/');
  return HARD_DENY_DIR.test(normalized);
}

function result(decision, reasonCode, detail = null) {
  return { decision, reasonCode, detail: detail ?? null };
}

function sameList(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function leaseBindingError(lease, facts) {
  if (!lease) return 'LEASE_REQUIRED';
  if (lease.revokedAt) return 'LEASE_REVOKED';
  if (Number.isFinite(lease.expiresAtMs) && Date.now() > lease.expiresAtMs) return 'LEASE_EXPIRED';
  if (lease.projectId !== facts.project?.id) return 'LEASE_PROJECT_MISMATCH';
  if (!lease.workspaceRealPath || !facts.repo?.workspaceRealPath) return 'LEASE_REPO_UNAVAILABLE';
  if (lease.workspaceRealPath.toLowerCase() !== facts.repo.workspaceRealPath.toLowerCase()) {
    return 'LEASE_REPO_MISMATCH';
  }
  if (lease.branch !== undefined && lease.branch !== null && facts.repo.branch && lease.branch !== facts.repo.branch) {
    return 'LEASE_BRANCH_MISMATCH';
  }
  if (lease.baselineHead && facts.repo.head && lease.baselineHead !== facts.repo.head) {
    return 'LEASE_HEAD_MISMATCH';
  }
  if (!Array.isArray(lease.operations) || !lease.operations.includes('apply_patch')) {
    return 'LEASE_OPERATION_NOT_ALLOWED';
  }
  if (!Array.isArray(facts.patches) || facts.patches.length === 0) return 'PATCH_REQUIRED';
  if (lease.maxFiles !== undefined && facts.patches.length > lease.maxFiles) return 'LEASE_FILE_LIMIT';
  if (lease.maxDiffBytes !== undefined && Number(facts.totalBytes) > lease.maxDiffBytes) return 'LEASE_SIZE_LIMIT';
  if (lease.maxApplies !== undefined && Number(lease.uses || 0) >= Number(lease.maxApplies)) {
    return 'LEASE_APPLY_LIMIT';
  }
  for (const patch of facts.patches) {
    if (isHardDeniedPath(patch.relative)) return 'HARD_DENY_SECURITY_PATH';
    if (!isInScope(patch.relative, lease.paths || [])) return 'LEASE_PATH_OUTSIDE_SCOPE';
  }
  return null;
}

/**
 * Decide one gated operation.
 *
 * @param {object} input
 * @param {'manual'|'tier1'|'tier2'} input.mode
 * @param {number} input.policyVersion
 * @param {'run_command'|'run_tests'|'apply_patch'|'agent_run'} input.operation
 * @param {object} input.facts gateway-resolved facts only
 * @param {object|null} input.lease verified lease record (HMAC already checked)
 * @param {string|null} input.leaseError reason from cryptographic/expiry verification
 */
export function evaluatePolicy({
  mode = 'manual', policyVersion, operation, facts = {}, lease = null, leaseError = null
}) {
  if (!MODES.includes(mode)) {
    return result(DECISION.REQUIRE_LOCAL_APPROVAL, 'MODE_UNKNOWN');
  }
  if (!operation) return result(DECISION.DENY, 'OPERATION_REQUIRED');

  // Hard-deny first. Nothing below can override these.
  if (leaseError) return result(DECISION.DENY, leaseError);

  if (operation === 'run_command') {
    const command = facts.command || {};
    if (!command.commandId) return result(DECISION.DENY, 'COMMAND_REQUIRED');
    if (command.exposed !== true) return result(DECISION.DENY, 'COMMAND_NOT_EXPOSED');
    if (command.readOnly !== true) return result(DECISION.DENY, 'COMMAND_NOT_READ_ONLY');
    if (!Array.isArray(command.args) || !Array.isArray(command.expectedArgs)) {
      return result(DECISION.DENY, 'COMMAND_PLAN_UNAVAILABLE');
    }
    if (!sameList(command.args, command.expectedArgs)) {
      return result(DECISION.DENY, 'COMMAND_PLAN_MISMATCH');
    }
    if (!command.executable || !command.cwd) return result(DECISION.DENY, 'COMMAND_PLAN_INCOMPLETE');
    if ((mode === 'tier1' || mode === 'tier2') && TIER1_COMMANDS.has(command.commandId)) {
      return result(DECISION.ALLOW_AUTO, 'TIER1_EXACT_COMMAND', {
        commandId: command.commandId,
        planHash: hashPayload({
          commandId: command.commandId,
          executable: command.executable,
          args: command.args,
          cwd: command.cwd,
          policyVersion
        })
      });
    }
    return result(DECISION.REQUIRE_LOCAL_APPROVAL, 'COMMAND_REQUIRES_APPROVAL');
  }

  if (operation === 'run_tests') {
    // A test runner that imports repository code is arbitrary code execution.
    // Auto-approval is only possible when a project profile proves a real
    // isolated runner; the shipped profiles do not.
    if (facts.testIsolation?.verified === true && (mode === 'tier1' || mode === 'tier2')) {
      return result(DECISION.ALLOW_AUTO, 'TIER1_ISOLATED_TEST', {
        planHash: facts.planHash || null
      });
    }
    return result(DECISION.REQUIRE_LOCAL_APPROVAL, 'TEST_ISOLATION_NOT_VERIFIED');
  }

  if (operation === 'apply_patch') {
    if (!Array.isArray(facts.patches) || facts.patches.length === 0) {
      return result(DECISION.DENY, 'PATCH_REQUIRED');
    }
    for (const patch of facts.patches) {
      const relative = String(patch.relative || '').replace(/\\/g, '/');
      if (!relative) return result(DECISION.DENY, 'PATCH_PATH_REQUIRED');
      if (isHardDeniedPath(relative)) return result(DECISION.DENY, 'HARD_DENY_SECURITY_PATH', relative);
    }
    if (!lease) {
      return result(DECISION.REQUIRE_LOCAL_APPROVAL, 'LEASE_REQUIRED_FOR_SCOPED_WRITE');
    }
    if (mode !== 'tier2') {
      // A lease never upgrades a manual/tier1 deployment.
      return result(DECISION.REQUIRE_LOCAL_APPROVAL, 'LEASE_TIER_DISABLED');
    }
    const binding = leaseBindingError(lease, facts);
    if (binding) return result(DECISION.DENY, binding);
    return result(DECISION.ALLOW_SCOPED, 'LEASE_SCOPE_MATCH', { leaseId: lease.leaseId });
  }

  if (operation === 'agent_run') {
    // Agents execute outside the gateway's write path. Tier 2 is
    // gateway-mediated apply_patch only; agent.run remains manual.
    if (lease) return result(DECISION.DENY, 'AGENT_RUN_SCOPED_NOT_SUPPORTED');
    return result(DECISION.REQUIRE_LOCAL_APPROVAL, 'AGENT_RUN_REQUIRES_APPROVAL');
  }

  return result(DECISION.DENY, 'UNKNOWN_OPERATION');
}
