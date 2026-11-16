// Explicit agent registry. Executables and argument templates are configuration,
// never caller input. An agent is usable only when its executable exists and its
// version probe succeeds.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();

export function loadAgents(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw.agents !== 'object') {
    throw new Error('AGENT_REGISTRY_INVALID');
  }
  return raw.agents;
}

export function verifyAgent(agentId, agent, { force = false } = {}) {
  const cached = cache.get(agentId);
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached.value;

  const result = { agentId, available: false, version: null, reason: null };
  if (!agent || !agent.executable) {
    result.reason = agent?.unavailableReason || 'EXECUTABLE_NOT_CONFIGURED';
    cache.set(agentId, { at: Date.now(), value: result });
    return result;
  }
  if (!fs.existsSync(agent.executable)) {
    result.reason = 'EXECUTABLE_NOT_FOUND';
    cache.set(agentId, { at: Date.now(), value: result });
    return result;
  }
  try {
    const probe = spawnSync(agent.executable, agent.versionArgs || ['--version'], {
      timeout: 15000,
      shell: false,
      windowsHide: true,
      encoding: 'utf8'
    });
    const output = `${probe.stdout || ''}\n${probe.stderr || ''}`.trim();
    if (probe.status !== 0) {
      result.reason = `VERSION_PROBE_EXIT_${probe.status}`;
    } else if (agent.versionPattern && !new RegExp(agent.versionPattern).test(output)) {
      result.reason = 'VERSION_PATTERN_MISMATCH';
    } else {
      result.available = true;
      result.version = output.split(/\r?\n/)[0].slice(0, 120);
    }
  } catch (error) {
    result.reason = `VERSION_PROBE_FAILED:${error.code || error.message}`;
  }
  cache.set(agentId, { at: Date.now(), value: result });
  return result;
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
