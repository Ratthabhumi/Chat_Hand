#!/usr/bin/env node
// Local, human-only approval CLI for the Chat_Hand MCP control plane.
// ChatGPT (or any MCP caller) cannot invoke this: it is not exposed as a tool,
// it requires local filesystem access, and interactive mode requires a TTY.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { ApprovalGate } from './lib/approvals.mjs';
import { AuditLog } from './lib/audit.mjs';
import { resolveStateDir } from './lib/state.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = process.env.CHATHAND_POLICY || path.join(HERE, 'policy.json');
const policy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));

// --state-dir lets a local operator approve against an explicit state directory
// (for example a disposable smoke run) without depending on shell-specific
// environment syntax. It never changes which decisions are allowed.
const ARGV = process.argv.slice(2);
function takeFlag(name) {
  const index = ARGV.indexOf(name);
  if (index < 0) return null;
  const value = ARGV[index + 1];
  ARGV.splice(index, value === undefined ? 1 : 2);
  return value === undefined ? null : value;
}
const stateDirOverride = takeFlag('--state-dir');
const stateDir = stateDirOverride ? path.resolve(stateDirOverride) : resolveStateDir(policy);
const gate = new ApprovalGate(stateDir, { ttlSeconds: policy.approvalTtlSeconds || 300 });
const audit = new AuditLog(stateDir);

function usage() {
  console.log(`Chat_Hand local approval gate

Usage:
  node gateway/approve.mjs --list [--state-dir <path>]
  node gateway/approve.mjs <approval-id> [--state-dir <path>]            (interactive: type APPROVE)
  node gateway/approve.mjs <approval-id> [--state-dir <path>] --approve  (non-interactive, local use only)
  node gateway/approve.mjs <approval-id> --deny
  node gateway/approve.mjs <approval-id> --revoke

Approval is single-use and expires after ${gate.ttlSeconds} seconds.
State directory: ${stateDir}
`);
}

function formatRequest(record) {
  const ctx = record.context && typeof record.context === 'object' ? record.context : {};
  const lines = [
    '',
    '  Approval ID : ' + record.id,
    '  Tool        : ' + record.tool,
    '  Operation   : ' + record.operation,
    '  Target      : ' + record.target,
    '  Summary     : ' + (record.summary || '(none)'),
    '  Created     : ' + record.createdAt,
    '  Expires     : ' + record.expiresAt,
    '  Payload hash: ' + record.payloadHash,
    '  Status      : ' + record.status
  ];
  if (ctx.project) lines.push('  Project     : ' + ctx.project);
  if (ctx.sessionId) lines.push('  Session     : ' + ctx.sessionId);
  if (ctx.agentId) lines.push('  Agent       : ' + ctx.agentId + (ctx.role ? ` (role=${ctx.role})` : ''));
  else if (ctx.role) lines.push('  Role        : ' + ctx.role);
  if (ctx.branch || ctx.head) lines.push(`  Git         : branch=${ctx.branch || 'n/a'} head=${ctx.head || 'n/a'}`);
  if (ctx.requestedScope !== undefined && ctx.requestedScope !== null) {
    const scopeText = Array.isArray(ctx.requestedScope) ? ctx.requestedScope.join(', ') : String(ctx.requestedScope);
    lines.push('  Scope       : ' + (scopeText || '(none)'));
  }
  if (ctx.whyApprovalRequired) lines.push('  Why required: ' + ctx.whyApprovalRequired);
  if (ctx.trustGrant) {
    lines.push(`  Trust Grant : applicable=${Boolean(ctx.trustGrant.applicable)} (${ctx.trustGrant.reason || ctx.trustGrant.status || 'none'})`);
  }
  lines.push(`  Revoke cmd  : node "${path.join(HERE, 'approve.mjs')}" ${record.id} --revoke`);
  if (record.preview) {
    lines.push('', '  ---- exact requested operation ----');
    const safe = String(record.preview).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '?');
    for (const line of safe.split('\n')) lines.push('  ' + line);
    lines.push('  -----------------------------------');
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const argv = ARGV;
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    usage();
    process.exit(argv.length === 0 ? 1 : 0);
  }

  if (argv[0] === '--list') {
    const pending = gate.listPending().filter((record) => record.status === 'pending');
    if (pending.length === 0) {
      console.log('No pending approvals.');
      return;
    }
    for (const record of pending) console.log(formatRequest(record));
    return;
  }

  const id = argv[0];
  const mode = argv[1];

  let record;
  try {
    record = gate.read(id);
  } catch {
    record = null;
  }
  if (!record) {
    console.error(`Approval not found: ${id}`);
    process.exit(2);
  }

  console.log(formatRequest(record));

  if (mode === '--revoke') {
    const result = gate.revoke(id, { note: 'cli:--revoke' });
    if (!result.ok) {
      console.error(`Revocation rejected: ${result.reason}`);
      process.exit(3);
    }
    audit.record({
      event: 'approval.local_decision',
      approvalId: id,
      tool: record.tool,
      operation: record.operation,
      target: record.target,
      decision: 'revoked',
      result: 'revoked'
    });
    console.log('Decision recorded: revoked');
    return;
  }

  let decision = null;
  if (mode === '--approve') decision = 'approved';
  else if (mode === '--deny') decision = 'denied';
  else {
    if (!process.stdin.isTTY) {
      console.error('Interactive approval requires a TTY. Use --approve or --deny explicitly from a local terminal.');
      process.exit(2);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => rl.question('Type APPROVE to authorize this exact operation, anything else cancels: ', resolve));
    rl.close();
    decision = answer.trim() === 'APPROVE' ? 'approved' : 'denied';
  }

  const result = gate.decide(id, decision, `cli:${mode || 'interactive'}`);
  if (!result.ok) {
    console.error(`Decision rejected: ${result.reason}`);
    process.exit(3);
  }

  audit.record({
    event: 'approval.local_decision',
    approvalId: id,
    tool: record.tool,
    operation: record.operation,
    target: record.target,
    decision,
    result: decision
  });

  console.log(`Decision recorded: ${decision}`);
  if (decision === 'approved') {
    console.log('The MCP caller must now repeat the identical tool call with approval_id = ' + id + '. It can be used once.');
  }
}

main().catch((error) => {
  console.error('Approval CLI failed:', error.message);
  process.exit(1);
});
