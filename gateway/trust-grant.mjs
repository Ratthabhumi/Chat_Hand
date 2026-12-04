#!/usr/bin/env node
// Local human control for one-time Trust Grants. This file is intentionally NOT
// exposed as an MCP tool. A grant can only be created or revoked by a human on
// this host, in an interactive terminal, after typing the exact confirmation
// phrase. There is no --yes bypass for grant creation.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveStateDir } from './lib/state.mjs';
import { loadProjects, selectProject } from './lib/profiles.mjs';
import { loadAgents } from './lib/agents.mjs';
import { loadRouting } from './lib/routing.mjs';
import { AuditLog } from './lib/audit.mjs';
import {
  TrustGrantStore, DEFAULT_GRANT_MINUTES, MAX_GRANT_MINUTES, MAX_GRANT_USES,
  MAX_GRANT_TIMEOUT_SEC, GRANT_OPERATIONS, isControlPlaneWorkspace,
  agentBindingFingerprint, routingBindingFingerprint
} from './lib/trust-grant.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = process.env.CHATHAND_POLICY || path.join(HERE, 'policy.json');
const policy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
const PROJECTS_DIR = process.env.CHATHAND_PROJECTS_DIR || path.join(HERE, 'projects');
const AGENTS_FILE = process.env.CHATHAND_AGENTS_FILE || path.join(HERE, 'agents.json');
const ROUTING_FILE = process.env.CHATHAND_ROUTING || path.join(HERE, 'model-routing.json');

const ARGV = process.argv.slice(2);
const YES_REQUESTED = ARGV.includes('--yes');
function takeFlag(name) {
  const index = ARGV.indexOf(name);
  if (index < 0) return null;
  const value = ARGV[index + 1];
  ARGV.splice(index, value === undefined ? 1 : 2);
  return value === undefined ? null : value;
}
function takeRepeated(name) {
  const values = [];
  for (;;) {
    const index = ARGV.indexOf(name);
    if (index < 0) break;
    const value = ARGV[index + 1];
    ARGV.splice(index, value === undefined ? 1 : 2);
    if (value !== undefined) values.push(value);
  }
  return values;
}

const stateOverride = takeFlag('--state-dir');
const stateDir = stateOverride ? path.resolve(stateOverride) : resolveStateDir(policy);

const audit = new AuditLog(stateDir);
const store = new TrustGrantStore(stateDir, { policyVersion: policy.version, audit });

function usage() {
  console.log(`Chat_Hand One-time Local Trust Grant
Usage:
  node gateway/trust-grant.mjs create --project <id> --agent <id> --role writer --scope <path> [--scope <path>] [--operation agent.run] [--minutes 120] [--max-uses 20] [--max-timeout 600]
  node gateway/trust-grant.mjs list
  node gateway/trust-grant.mjs show <grantId>
  node gateway/trust-grant.mjs revoke <grantId>
  node gateway/trust-grant.mjs revoke-all
Global flags: --state-dir <path>
State directory: ${stateDir}
Grant directory: ${store.dir}
Operations allowed by this build: ${GRANT_OPERATIONS.join(', ')}
Creation requires a real local terminal and the typed phrase TRUST. --yes is
not accepted. read_only grants are disabled until read confinement exists; use
manual approval for read_only agent runs. A grant cannot be created, modified,
renewed or revoked by an MCP caller.`);
}

async function confirm(phrase) {
  // A grant changes the security boundary. Require a real local terminal and a
  // typed phrase; a headless agent/test process cannot mint one.
  if (!process.stdin.isTTY) {
    console.error('Refusing non-interactive Trust Grant change. Run this in a local terminal.');
    return { ok: false, method: null };
  }
  if (YES_REQUESTED) {
    console.error('--yes is not supported for Trust Grant changes. Type the confirmation phrase in the terminal.');
    return { ok: false, method: null };
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(`Type ${phrase} to confirm: `, (value) => {
    rl.close();
    resolve(value);
  }));
  return answer.trim() === phrase
    ? { ok: true, method: 'interactive_tty_typed_phrase' }
    : { ok: false, method: null };
}

function git(workspace, args) {
  const result = spawnSync('git', ['-C', workspace, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  });
  if (result.status !== 0) return null;
  return String(result.stdout || '').trim();
}

function repoIdentity(project) {
  const branch = git(project.workspace, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = git(project.workspace, ['rev-parse', 'HEAD']);
  if (!branch || !head) throw new Error('GRANT_GIT_IDENTITY_REQUIRED');
  return { branch, head };
}

function printGrant(record) {
  const { hmac, ...safe } = record;
  console.log(JSON.stringify(safe, null, 2));
}

async function create() {
  const projectId = takeFlag('--project') || process.env.CHATHAND_PROJECT || 'eims';
  const agentId = takeFlag('--agent') || 'opencode';
  const role = takeFlag('--role') || 'writer';
  const minutes = Number(takeFlag('--minutes') || DEFAULT_GRANT_MINUTES);
  const maxUses = Number(takeFlag('--max-uses') || 20);
  const maxTimeoutSec = Number(takeFlag('--max-timeout') || 600);
  const scopes = takeRepeated('--scope');
  const operations = takeRepeated('--operation');
  const requestedOps = operations.length ? operations : ['agent.run'];

  if (role === 'read_only') {
    console.error('read_only Trust Grants are disabled until read confinement exists. Use manual approval for read_only runs.');
    process.exit(2);
  }
  if (role !== 'writer') { console.error('--role must be writer.'); process.exit(2); }
  if (scopes.length === 0) { console.error('At least one --scope is required.'); process.exit(2); }
  if (!(minutes >= 1 && minutes <= MAX_GRANT_MINUTES)) {
    console.error(`--minutes must be 1..${MAX_GRANT_MINUTES}.`); process.exit(2);
  }
  if (!(maxUses >= 1 && maxUses <= MAX_GRANT_USES)) {
    console.error(`--max-uses must be 1..${MAX_GRANT_USES}.`); process.exit(2);
  }
  if (!(maxTimeoutSec >= 10 && maxTimeoutSec <= MAX_GRANT_TIMEOUT_SEC)) {
    console.error(`--max-timeout must be 10..${MAX_GRANT_TIMEOUT_SEC}.`); process.exit(2);
  }

  const projects = loadProjects(PROJECTS_DIR, { workspaceOverride: process.env.CHATHAND_WORKSPACE });
  const project = selectProject(projects, projectId);
  if (!project.enabled) { console.error('Project is disabled.'); process.exit(2); }
  if (!project.allowedAgents.has(agentId)) { console.error('Agent not allowed for project.'); process.exit(2); }
  if (!project.allowedRoles.has(role)) { console.error('Role not allowed for project.'); process.exit(2); }
  if (isControlPlaneWorkspace(project.workspace)) {
    console.error('Refusing a Trust Grant for the Chat_HAND control-plane workspace. Use manual approval.');
    process.exit(2);
  }

  let agents;
  let routing;
  let agentFingerprint;
  let routingFingerprint;
  try {
    agents = loadAgents(AGENTS_FILE);
    routing = loadRouting(ROUTING_FILE);
    if (!routing.ok) throw new Error(`GRANT_ROUTING_INVALID:${(routing.errors || [])[0] || 'manifest invalid'}`);
    const agent = agents[agentId];
    if (!agent) throw new Error('GRANT_AGENT_NOT_REGISTERED');
    if (!agent.modes?.[role]) throw new Error('GRANT_AGENT_MODE_REQUIRED');
    agentFingerprint = agentBindingFingerprint(agent, role);
    routingFingerprint = routingBindingFingerprint(routing.manifest, agentId, role);
  } catch (error) {
    console.error(String(error.message || error));
    process.exit(2);
  }

  const identity = repoIdentity(project);

  console.error('Trust Grant request:');
  console.error(`  project : ${projectId}`);
  console.error(`  workspace: ${project.workspace}`);
  console.error(`  branch  : ${identity.branch}`);
  console.error(`  head    : ${identity.head}`);
  console.error(`  agent   : ${agentId} (${role})`);
  console.error(`  agent binding: ${agentFingerprint.slice(0, 16)}...`);
  console.error(`  routing : ${routing.manifest.policyVersion} / ${routingFingerprint.slice(0, 16)}...`);
  console.error(`  scope   : ${scopes.join(', ')}`);
  console.error(`  ops     : ${requestedOps.join(', ')}`);
  console.error(`  minutes : ${minutes}  maxUses: ${maxUses}  maxTimeout: ${maxTimeoutSec}s`);
  const confirmation = await confirm('TRUST');
  if (!confirmation.ok) { console.error('Cancelled.'); process.exit(3); }

  // The printed binding is what the human confirmed. Re-read it once more after
  // the prompt; if anything changed while the operator was typing, refuse and
  // make them confirm the new facts instead of minting a stale grant.
  let finalIdentity;
  let finalAgentFingerprint;
  let finalRoutingFingerprint;
  let finalRoutingPolicyVersion;
  try {
    finalIdentity = repoIdentity(project);
    const freshAgents = loadAgents(AGENTS_FILE);
    const freshRouting = loadRouting(ROUTING_FILE);
    if (!freshRouting.ok) throw new Error('GRANT_ROUTING_INVALID');
    if (!freshAgents[agentId] || !freshAgents[agentId].modes?.[role]) throw new Error('GRANT_AGENT_MODE_REQUIRED');
    finalAgentFingerprint = agentBindingFingerprint(freshAgents[agentId], role);
    finalRoutingFingerprint = routingBindingFingerprint(freshRouting.manifest, agentId, role);
    finalRoutingPolicyVersion = freshRouting.manifest.policyVersion;
    if (finalIdentity.branch !== identity.branch || finalIdentity.head !== identity.head
        || finalAgentFingerprint !== agentFingerprint
        || finalRoutingFingerprint !== routingFingerprint
        || finalRoutingPolicyVersion !== routing.manifest.policyVersion) {
      throw new Error('GRANT_BINDING_DRIFT: re-run create and confirm the new binding');
    }
  } catch (error) {
    console.error(String(error.message || error));
    process.exit(2);
  }

  try {
    const record = store.create({
      projectId,
      workspaceRealPath: project.workspace,
      branch: finalIdentity.branch,
      head: finalIdentity.head,
      agentId,
      role,
      scope: scopes,
      operations: requestedOps,
      minutes,
      maxUses,
      maxTimeoutSec,
      createdBy: `${process.env.USERNAME || 'local'}\\${process.env.COMPUTERNAME || 'host'}`,
      confirmationMethod: confirmation.method,
      agentFingerprint: finalAgentFingerprint,
      routingFingerprint: finalRoutingFingerprint,
      routingPolicyVersion: finalRoutingPolicyVersion
    });
    console.log(`Trust Grant created: ${record.grantId}`);
    console.log(`Expires: ${record.expiresAt}  maxUses: ${record.maxUses}`);
    printGrant(record);
  } catch (error) {
    console.error(String(error.message || error));
    process.exit(2);
  }
}

async function main() {
  if (ARGV.length === 0 || ARGV[0] === '--help' || ARGV[0] === '-h') {
    usage();
    process.exit(ARGV.length === 0 ? 1 : 0);
  }
  const command = ARGV.shift();

  if (command === 'create') return create();

  if (command === 'list') {
    const grants = store.list();
    if (grants.length === 0) { console.log('No grants.'); return; }
    for (const grant of grants) {
      const state = grant.status === 'revoked' ? 'revoked'
        : (Date.now() > grant.expiresAtMs ? 'expired' : 'active');
      console.log(`${grant.grantId}  ${state}  ${grant.projectId}/${grant.agentId}/${grant.role}  scope=${grant.scope.join(',')}  uses=${grant.uses}/${grant.maxUses}  expires=${grant.expiresAt}`);
    }
    return;
  }

  if (command === 'show') {
    const id = ARGV.shift();
    const grant = store.get(id);
    if (!grant) { console.error('Grant not found.'); process.exit(2); }
    printGrant(grant);
    return;
  }

  if (command === 'revoke') {
    const id = ARGV.shift();
    const confirmation = await confirm('REVOKE');
    if (!confirmation.ok) { console.error('Cancelled.'); process.exit(3); }
    const result = await store.revoke(id, { note: 'local revoke', confirmationMethod: confirmation.method });
    if (!result.ok) { console.error(result.reason); process.exit(2); }
    if (result.auditError) console.error(`Warning: revocation applied but audit failed (${result.auditError}).`);
    console.log(`Revoked ${id}. New uses are denied immediately. Already running jobs are not cancelled.`);
    return;
  }

  if (command === 'revoke-all') {
    const confirmation = await confirm('REVOKE ALL');
    if (!confirmation.ok) { console.error('Cancelled.'); process.exit(3); }
    const result = await store.revokeAll({ note: 'local revoke-all', confirmationMethod: confirmation.method });
    console.log(`Revoked ${result.revoked.length} grant(s). New uses are denied immediately. Already running jobs are not cancelled.`);
    if (result.auditErrors.length > 0) {
      console.error(`Warning: ${result.auditErrors.length} revocation(s) applied but could not be audited.`);
    }
    return;
  }

  console.error(`Unknown command: ${command}`);
  usage();
  process.exit(2);
}

main().catch((error) => {
  console.error(String(error.message || error));
  process.exit(2);
});
