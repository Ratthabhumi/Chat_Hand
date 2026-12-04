// Model routing policy for the Chat_Hand control plane.
//
// One source of truth (gateway/model-routing.json). The registry
// (gateway/agents.json) is only the argv template; this module proves that the
// argv the runner will actually execute matches the policy. Any ambiguity is a
// refusal, never a fallback to a library default.

import fs from 'node:fs';

const MODEL_FORMAT = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(#[A-Za-z0-9._-]+)?$/;

export const MODEL_ERROR_CODES = Object.freeze({
  NOT_ALLOWED: 'MODEL_NOT_ALLOWED',
  UNAVAILABLE: 'MODEL_UNAVAILABLE',
  ROUTING_MISMATCH: 'MODEL_ROUTING_MISMATCH',
  CONFIG_INVALID: 'MODEL_CONFIG_INVALID'
});

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

function validateRole(entry, where, errors, allowed) {
  if (!entry || typeof entry !== 'object') {
    errors.push(`${where}: missing role entry`);
    return;
  }
  if (!isNonEmptyString(entry.purpose)) errors.push(`${where}: purpose is required`);
  if (!isPositiveInt(entry.timeoutSec)) errors.push(`${where}: timeoutSec must be a positive integer`);
  if (!Array.isArray(entry.fallbacks)) errors.push(`${where}: fallbacks must be an array`);
  if (entry.model === null || entry.model === undefined) {
    if (entry.modelSource !== 'cli-default') {
      errors.push(`${where}: model may be null only when modelSource is "cli-default"`);
    }
  } else if (!isNonEmptyString(entry.model) || !MODEL_FORMAT.test(entry.model)) {
    errors.push(`${where}: model must look like provider/model`);
  } else {
    if (entry.modelSource !== 'pinned') {
      // An explicit model is only meaningful when it is declared as pinned.
      errors.push(`${where}: modelSource must be "pinned" for an explicit model`);
    }
    if (!allowed.includes(entry.model)) {
      errors.push(`${where}: model ${entry.model} is not in allowedModels`);
    }
  }
  for (const fallback of Array.isArray(entry.fallbacks) ? entry.fallbacks : []) {
    if (!isNonEmptyString(fallback) || !MODEL_FORMAT.test(fallback)) {
      errors.push(`${where}: fallback is not provider/model`);
    } else if (!allowed.includes(fallback)) {
      errors.push(`${where}: fallback ${fallback} is not in allowedModels`);
    }
  }
}

/**
 * Load and validate the routing manifest.
 * @returns {{ok: boolean, manifest: object|null, errors: string[]}}
 */
export function loadRouting(file) {
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { ok: false, manifest: null, errors: [`unreadable manifest: ${error.code || error.message}`] };
  }
  if (manifest.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!isNonEmptyString(manifest.policyVersion)) errors.push('policyVersion is required');
  if (!Array.isArray(manifest.allowedModels) || manifest.allowedModels.length === 0) {
    errors.push('allowedModels must be a non-empty array');
  } else {
    for (const model of manifest.allowedModels) {
      if (!isNonEmptyString(model) || !MODEL_FORMAT.test(model)) {
        errors.push(`allowedModels entry is not provider/model: ${String(model).slice(0, 60)}`);
      }
    }
  }
  if (!manifest.agents || typeof manifest.agents !== 'object') {
    errors.push('agents must be an object');
  } else {
    const allowList = Array.isArray(manifest.allowedModels) ? manifest.allowedModels : [];
    if (new Set(allowList).size !== allowList.length) errors.push('allowedModels contains duplicates');
    for (const [agentId, roles] of Object.entries(manifest.agents)) {
      if (!roles || typeof roles !== 'object') {
        errors.push(`agents.${agentId}: must map roles`);
        continue;
      }
      for (const [role, entry] of Object.entries(roles)) {
        validateRole(entry, `agents.${agentId}.${role}`, errors, allowList);
      }
    }
  }
  return { ok: errors.length === 0, manifest: errors.length === 0 ? manifest : null, errors };
}

/** The model the runner will actually pass, or null when the argv carries none. */
export function extractModel(args) {
  if (!Array.isArray(args)) return null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--model' || arg === '-m') {
      return typeof args[index + 1] === 'string' ? args[index + 1] : null;
    }
    if (typeof arg === 'string' && arg.startsWith('--model=')) return arg.slice('--model='.length);
  }
  return null;
}

export function providerOf(model) {
  return isNonEmptyString(model) && model.includes('/') ? model.split('/')[0] : null;
}

/** Number of model-selecting flags anywhere in an argv (duplicates are drift). */
export function countModelFlags(args) {
  if (!Array.isArray(args)) return 0;
  let count = 0;
  for (const arg of args) {
    if (typeof arg !== 'string') continue;
    if (arg === '--model' || arg === '-m' || arg.startsWith('--model=')) count += 1;
  }
  return count;
}

/**
 * Prove that this agent/role will execute exactly the manifest's model.
 * Fails closed: unknown agent/role, a missing/extra/duplicated --model, or a
 * model that is not allowlisted is a refusal.
 *
 * `templateArgs` is the registry argv (with `{prompt}`); `args` is the resolved
 * argv the runner will execute. A prompt that smuggles its own `--model` adds a
 * flag that the template does not have, which is rejected here.
 */
export function checkRouting(manifest, agentId, role, args, templateArgs) {
  const entry = manifest?.agents?.[agentId]?.[role];
  if (!entry) {
    return { ok: false, code: MODEL_ERROR_CODES.ROUTING_MISMATCH, detail: `${agentId}/${role} has no routing entry` };
  }
  const templateFlags = templateArgs ? countModelFlags(templateArgs) : countModelFlags(args);
  const flags = countModelFlags(args);
  if (flags > 1 || flags > templateFlags) {
    return { ok: false, code: MODEL_ERROR_CODES.ROUTING_MISMATCH, detail: `${agentId}/${role} resolved argv contains ${flags} model flag(s), template ${templateFlags}` };
  }
  const actual = extractModel(args);
  if (entry.model === null || entry.model === undefined) {
    if (actual) {
      return { ok: false, code: MODEL_ERROR_CODES.ROUTING_MISMATCH, detail: `${agentId}/${role} must not pin a model (argv has ${actual})` };
    }
    return { ok: true, model: null, modelSource: 'cli-default', provider: null, allowed: true };
  }
  if (actual === null) {
    return { ok: false, code: MODEL_ERROR_CODES.ROUTING_MISMATCH, detail: `${agentId}/${role} argv has no --model; it would inherit a library default` };
  }
  if (!MODEL_FORMAT.test(String(actual))) {
    return { ok: false, code: MODEL_ERROR_CODES.CONFIG_INVALID, detail: `${agentId}/${role} argv model is malformed: ${String(actual).slice(0, 60)}` };
  }
  if (actual !== entry.model) {
    return { ok: false, code: MODEL_ERROR_CODES.ROUTING_MISMATCH, detail: `argv=${actual} manifest=${entry.model}` };
  }
  if (!manifest.allowedModels.includes(actual)) {
    return { ok: false, code: MODEL_ERROR_CODES.NOT_ALLOWED, detail: actual };
  }
  return { ok: true, model: actual, modelSource: 'pinned', provider: providerOf(actual), allowed: true };
}

/** Preflight evidence written by scripts/Verify-AgentRouting.ps1 (may be absent). */
export function readPreflight(file, expectedPolicyVersion = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // Windows PowerShell writes a BOM
    const record = JSON.parse(text);
    const policyVersion = record.policyVersion || null;
    const stale = Boolean(expectedPolicyVersion) && Boolean(policyVersion) && policyVersion !== expectedPolicyVersion;
    const declared = record.preflightPassed === true || record.summary?.preflightPassed === true;
    return {
      passed: declared && !stale,
      stale,
      verifiedAt: record.observedUtc || null,
      liveSmoke: record.liveSmoke || record.summary?.liveSmoke || 'not-run',
      policyVersion
    };
  } catch {
    return { passed: false, stale: false, verifiedAt: null, liveSmoke: 'not-run', policyVersion: null };
  }
}
