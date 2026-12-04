#!/usr/bin/env node
// Local human control for ALAP. This file is intentionally NOT exposed as an MCP
// tool. Creating, extending or revoking a lease requires local access to this
// host and an explicit confirmation.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveStateDir } from './lib/state.mjs';
import { loadProjects, selectProject, isDeniedRelative } from './lib/profiles.mjs';
import { resolveInside } from './lib/paths.mjs';
import { LeaseStore, DEFAULT_MINUTES, MAX_MINUTES } from './lib/lease.mjs';
import { isHardDeniedPath } from './lib/auto-approve.mjs';
import { verifyChainFile, auditFilesInChainOrder } from './lib/audit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = process.env.CHATHAND_POLICY || path.join(HERE, 'policy.json');
const policy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
const PROJECTS_DIR = process.env.CHATHAND_PROJECTS_DIR || path.join(HERE, 'projects');

const ARGV = process.argv.slice(2);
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
const stateDirOverride = takeFlag('--state-dir');
const stateDir = stateDirOverride ? path.resolve(stateDirOverride) : resolveStateDir(policy);
const yes = ARGV.includes('--yes');
const argYes = ARGV.indexOf('--yes');
if (argYes >= 0) ARGV.splice(argYes, 1);

const store = new LeaseStore(stateDir, { policyVersion: policy.version });
const MODE_FILE = path.join(stateDir, 'auto-approve.json');
const MODES = new Set(['manual', 'tier1', 'tier2']);

function usage() {
  console.log(`Chat_Hand Auto Local Approve (ALAP) local control
Usage:
  node gateway/local-control.mjs mode show
  node gateway/local-control.mjs mode manual|tier1|tier2 [--yes]
  node gateway/local-control.mjs lease create --project <id> --agent <id> --role writer --scope <path> [--scope <path>] [--minutes 30] [--max-files 20] [--max-bytes 262144] [--yes]
  node gateway/local-control.mjs lease list
  node gateway/local-control.mjs lease show <leaseId>
  node gateway/local-control.mjs lease revoke <leaseId>
  node gateway/local-control.mjs lease revoke-all [--yes]
  node gateway/local-control.mjs audit tail [--limit 20]
  node gateway/local-control.mjs audit verify
Global flags: --state-dir <path>
State directory: ${stateDir}
Mode file: ${MODE_FILE}
Lease directory: ${store.dir}
`);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function currentMode() {
  if (process.env.CHATHAND_AUTO_APPROVE === '0') return { mode: 'manual', reason: 'kill_switch' };
  const record = readJson(MODE_FILE);
  if (!record || record.policyVersion !== policy.version || !MODES.has(record.mode)) {
    return { mode: 'manual', reason: record ? 'invalid_or_version_drift' : 'not_configured' };
  }
  return { mode: record.mode, reason: 'configured', record };
}

async function confirm(text, phrase) {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    console.error(`Refusing non-interactive change. Re-run with --yes or type ${phrase} in a local terminal.`);
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(`Type ${phrase} to confirm: `, resolve));
  rl.close();
  return answer.trim() === phrase;
}

function git(workspace, args) {
  const result = spawnSync('git', ['-C', workspace, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0'
    }
  });
  if (result.status !== 0) return null;
  return String(result.stdout || '').trim();
}

function repoIdentity(project) {
  const branch = git(project.workspace, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = git(project.workspace, ['rev-parse', 'HEAD']);
  if (!branch || !head) throw new Error('LEASE_GIT_IDENTITY_REQUIRED');
  return { branch, head };
}

function printLease(record) {
  const { hmac, ...safe } = record;
  console.log(JSON.stringify(safe, null, 2));
}

async function main() {
  if (ARGV.length === 0 || ARGV[0] === '--help' || ARGV[0] === '-h') {
    usage();
    process.exit(ARGV.length === 0 ? 1 : 0);
  }

  const command = ARGV.shift();

  if (command === 'mode') {
    const action = ARGV.shift();
    if (action === 'show' || action === undefined) {
      const current = currentMode();
      console.log(JSON.stringify({
        mode: current.mode,
        reason: current.reason,
        policyVersion: policy.version,
        stateDir,
        modeFile: MODE_FILE,
        activeLeases: store.list().filter((lease) => !lease.revokedAt && Date.now() <= lease.expiresAtMs).length
      }, null, 2));
      return;
    }
    if (!MODES.has(action)) {
      console.error(`Unknown mode: ${action}`);
      process.exit(2);
    }
    if (!(await confirm(`switch ALAP mode to ${action}`, action === 'manual' ? 'MANUAL' : 'ENABLE'))) {
      console.error('Cancelled.');
      process.exit(3);
    }
    const record = {
      mode: action,
      policyVersion: policy.version,
      updatedAt: new Date().toISOString(),
      updatedBy: `${process.env.USERNAME || 'local'}`,
      note: action === 'manual' ? 'manual approval for all gated operations' : `${action} enabled locally`
    };
    fs.writeFileSync(MODE_FILE, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
    console.log(`ALAP mode set to ${action} (policy version ${policy.version}).`);
    return;
  }

  if (command === 'lease') {
    const action = ARGV.shift();
    if (action === 'list') {
      const leases = store.list();
      if (leases.length === 0) { console.log('No leases.'); return; }
      for (const lease of leases) {
        const state = lease.revokedAt ? 'revoked' : (Date.now() > lease.expiresAtMs ? 'expired' : 'active');
        console.log(`${lease.leaseId}  ${state}  ${lease.projectId}/${lease.agentId}/${lease.role}  paths=${lease.paths.join(',')}  expires=${lease.expiresAt}`);
      }
      return;
    }
    if (action === 'show') {
      const id = ARGV.shift();
      const lease = store.get(id);
      if (!lease) { console.error('Lease not found.'); process.exit(2); }
      printLease(lease);
      return;
    }
    if (action === 'revoke') {
      const id = ARGV.shift();
      if (!(await confirm(`revoke lease ${id}`, 'REVOKE'))) { console.error('Cancelled.'); process.exit(3); }
      const result = store.revoke(id);
      if (!result.ok) { console.error(result.reason); process.exit(2); }
      console.log(`Revoked ${id}. New scoped operations are denied immediately.`);
      return;
    }
    if (action === 'revoke-all') {
      if (!(await confirm('revoke all leases', 'REVOKE ALL'))) { console.error('Cancelled.'); process.exit(3); }
      const revoked = store.revokeAll();
      console.log(`Revoked ${revoked.length} lease(s).`);
      return;
    }
    if (action === 'create') {
      const projectId = takeFlag('--project') || process.env.CHATHAND_PROJECT || 'eims';
      const agentId = takeFlag('--agent') || 'claude_code';
      const role = takeFlag('--role') || 'writer';
      const minutes = Number(takeFlag('--minutes') || DEFAULT_MINUTES);
      const maxFiles = Number(takeFlag('--max-files') || 20);
      const maxBytes = Number(takeFlag('--max-bytes') || 262144);
      const maxApplies = Number(takeFlag('--max-applies') || 50);
      const scopes = takeRepeated('--scope');
      if (scopes.length === 0) { console.error('At least one --scope is required.'); process.exit(2); }
      if (!(minutes >= 1 && minutes <= MAX_MINUTES)) {
        console.error(`--minutes must be 1..${MAX_MINUTES}.`);
        process.exit(2);
      }
      const projects = loadProjects(PROJECTS_DIR, { workspaceOverride: process.env.CHATHAND_WORKSPACE });
      const project = selectProject(projects, projectId);
      if (!project.allowedAgents.has(agentId)) { console.error('Agent not allowed for project.'); process.exit(2); }
      if (!project.allowedRoles.has(role)) { console.error('Role not allowed for project.'); process.exit(2); }
      if (role !== 'writer') { console.error('Tier 2 leases are writer-only.'); process.exit(2); }
      const paths = [];
      for (const entry of scopes) {
        const resolved = resolveInside(project.workspace, entry);
        if (!resolved.ok) { console.error(`${resolved.reason}: ${entry}`); process.exit(2); }
        const relative = resolved.relative.replace(/\\/g, '/');
        if (!relative) { console.error(`SCOPE_INVALID: ${entry}`); process.exit(2); }
        if (isHardDeniedPath(relative)) { console.error(`SCOPE_HARD_DENIED: ${entry}`); process.exit(2); }
        if (isDeniedRelative(project, relative)) { console.error(`SCOPE_DENIED_BY_POLICY: ${entry}`); process.exit(2); }
        paths.push(relative);
      }
      const identity = repoIdentity(project);
      const preview = {
        projectId: project.id,
        workspaceRealPath: project.workspace,
        branch: identity.branch,
        baselineHead: identity.head,
        agentId,
        role,
        paths: [...new Set(paths)],
        operations: ['apply_patch'],
        minutes,
        maxFiles,
        maxDiffBytes: maxBytes,
        maxApplies,
        policyVersion: policy.version
      };
      console.log('About to create a scoped auto-approval lease:');
      console.log(JSON.stringify(preview, null, 2));
      if (!(await confirm('create this lease', 'CREATE'))) { console.error('Cancelled.'); process.exit(3); }
      const lease = store.create({
        ...preview,
        head: identity.head,
        createdBy: `${process.env.USERNAME || 'local'}@${process.env.COMPUTERNAME || 'host'}`
      });
      console.log(`Lease created: ${lease.leaseId}`);
      console.log(`Expires: ${lease.expiresAt}`);
      return;
    }
    usage();
    process.exit(2);
  }

  if (command === 'audit') {
    const action = ARGV.shift();
    const dir = path.join(stateDir, 'audit');
    const files = auditFilesInChainOrder(dir);
    if (action === 'verify') {
      let previous = null;
      let records = 0;
      for (const file of files) {
        const result = verifyChainFile(file, previous);
        if (!result.ok) {
          console.error(JSON.stringify({ ok: false, file: path.basename(file), ...result }, null, 2));
          process.exit(1);
        }
        previous = result.lastHash;
        records += result.count;
      }
      const headFile = path.join(dir, 'chain.head');
      if (fs.existsSync(headFile)) {
        const head = JSON.parse(fs.readFileSync(headFile, 'utf8'));
        if (head.hash !== previous) {
          console.error(JSON.stringify({ ok: false, reason: 'CHAIN_HEAD_MISMATCH', expected: head.hash, actual: previous }, null, 2));
          process.exit(1);
        }
      }
      console.log(JSON.stringify({ ok: true, files: files.length, records, lastHash: previous }, null, 2));
      return;
    }
    if (action !== 'tail') { usage(); process.exit(2); }
    const limit = Math.max(1, Math.min(Number(takeFlag('--limit') || 20), 200));
    if (files.length === 0) { console.log('No audit files.'); return; }
    const lines = fs.readFileSync(files[files.length - 1], 'utf8').trim().split('\n').filter(Boolean);
    for (const line of lines.slice(-limit)) console.log(line);
    return;
  }

  usage();
  process.exit(2);
}

main().catch((error) => {
  console.error('ALAP local control failed:', error.message);
  process.exit(1);
});
