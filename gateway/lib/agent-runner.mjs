#!/usr/bin/env node
// Detached agent runner for the EIMS Auto Job Relay.
//
// The control plane spawns this process with `detached: true` and hands it one
// job spec on stdin. The runner owns the agent child, redirects the agent's
// stdout/stderr straight into two files (by file descriptor, not by pipe), keeps
// a heartbeat, and writes exit metadata atomically.
//
// Because nothing in the write path goes through the MCP server, an MCP restart
// cannot break or kill a running agent. The runner opens no listener, accepts no
// further input, and executes exactly the argv it was given — it is never a
// caller-reachable surface.
//
// Spec (stdin, one JSON document):
//   { jobId, projectId, runToken, dir, command, args, cwd, env,
//     timeoutMs, maxBytes, stdoutPath, stderrPath }

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from './job-store.mjs';

const HEARTBEAT_MS = 2000;
const SIZE_CHECK_MS = 500;
const KILL_GRACE_MS = 10000;

function hashToken(token) {
  return createHash('sha256').update(String(token || '')).digest('hex');
}

function log(dir, message) {
  try {
    fs.appendFileSync(path.join(dir, 'runner.log'), `${new Date().toISOString()} ${message}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch { /* diagnostics must never break the run */ }
}

function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => {});
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
    }
  } catch { /* already gone */ }
}

function readSpec() {
  return new Promise((resolve, reject) => {
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { buffer += chunk; });
    process.stdin.on('end', () => {
      try {
        resolve(JSON.parse(buffer));
      } catch (error) {
        reject(error);
      }
    });
    process.stdin.on('error', reject);
  });
}

function insideDir(dir, file) {
  const resolved = path.resolve(file);
  return resolved.toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep.toLowerCase());
}

async function main() {
  let spec;
  try {
    spec = await readSpec();
  } catch (error) {
    process.stderr.write(`invalid spec: ${error.message}\n`);
    process.exit(2);
  }

  const {
    jobId, projectId, runToken, dir, command, args,
    cwd, env, timeoutMs, maxBytes, stdoutPath, stderrPath
  } = spec || {};

  if (!jobId || !projectId || !runToken || !dir || !command || !Array.isArray(args)) {
    process.stderr.write('incomplete spec\n');
    process.exit(2);
  }
  // The runner may only write inside its own job directory. This is a guard
  // against a malformed spec, not a substitute for the control plane's checks.
  if (!fs.existsSync(dir) || !insideDir(dir, stdoutPath) || !insideDir(dir, stderrPath)) {
    process.stderr.write('spec paths outside the job directory\n');
    process.exit(2);
  }

  const exitPath = path.join(dir, 'exit.json');
  const heartbeatPath = path.join(dir, 'heartbeat');
  const cap = Number(maxBytes) || 524288;

  writeJsonAtomic(path.join(dir, 'runner.json'), {
    runnerPid: process.pid,
    runTokenHash: hashToken(runToken),
    jobId,
    projectId,
    startedAt: new Date().toISOString(),
    command: path.basename(command),
    argCount: args.length,
    node: process.version
  });
  fs.writeFileSync(heartbeatPath, String(Date.now()), { encoding: 'utf8', mode: 0o600 });
  log(dir, `runner start pid=${process.pid} command=${path.basename(command)} args=${args.length}`);

  let stdoutFd = null;
  let stderrFd = null;
  let child = null;
  let done = false;
  let timedOut = false;
  let truncated = false;
  let killReason = null;

  const heartbeat = setInterval(() => {
    try { fs.writeFileSync(heartbeatPath, String(Date.now()), { encoding: 'utf8', mode: 0o600 }); } catch { /* noop */ }
  }, HEARTBEAT_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  const sizeCheck = setInterval(() => {
    if (!child || done) return;
    let total = 0;
    for (const file of [stdoutPath, stderrPath]) {
      try { total += fs.statSync(file).size; } catch { /* not yet created */ }
    }
    if (total > cap) {
      truncated = true;
      killReason = 'TRUNCATED';
      killTree(child.pid);
    }
  }, SIZE_CHECK_MS);
  if (typeof sizeCheck.unref === 'function') sizeCheck.unref();

  const finish = (code, signal, error) => {
    if (done) return;
    done = true;
    clearInterval(heartbeat);
    clearInterval(sizeCheck);
    if (timer) clearTimeout(timer);
    try { if (stdoutFd !== null) fs.closeSync(stdoutFd); } catch { /* noop */ }
    try { if (stderrFd !== null) fs.closeSync(stderrFd); } catch { /* noop */ }
    let stdoutBytes = 0;
    let stderrBytes = 0;
    try { stdoutBytes = fs.statSync(stdoutPath).size; } catch { /* noop */ }
    try { stderrBytes = fs.statSync(stderrPath).size; } catch { /* noop */ }
    writeJsonAtomic(exitPath, {
      jobId,
      projectId,
      runTokenHash: hashToken(runToken),
      runnerPid: process.pid,
      status: timedOut
        ? 'timed_out'
        : (killReason === 'TRUNCATED' || error
          ? 'failed'
          : (killReason === 'SIGNAL'
            ? 'cancelled'
            : (Number.isInteger(code) ? (code === 0 ? 'completed' : 'failed') : 'failed'))),
      exitCode: Number.isInteger(code) ? code : null,
      signal: signal || null,
      error: error ? String(error.message || error).slice(0, 300) : null,
      timedOut,
      truncated,
      killReason,
      stdoutBytes,
      stderrBytes,
      endedAt: new Date().toISOString()
    });
    log(dir, `runner done code=${code} signal=${signal || '-'} timedOut=${timedOut} truncated=${truncated}`);
    setTimeout(() => process.exit(0), 25).unref?.();
  };

  let timer = null;
  const arm = () => {
    const ms = Math.max(1000, Math.min(Number(timeoutMs) || 600000, 1800 * 1000));
    timer = setTimeout(() => {
      timedOut = true;
      killReason = 'TIMEOUT';
      log(dir, `timeout after ${ms} ms`);
      if (child) killTree(child.pid);
      setTimeout(() => {
        if (!done) finish(null, null, new Error('KILL_TIMEOUT'));
      }, KILL_GRACE_MS).unref?.();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  };

  try {
    fs.writeFileSync(stdoutPath, '', { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(stderrPath, '', { encoding: 'utf8', mode: 0o600 });
    stdoutFd = fs.openSync(stdoutPath, 'a', 0o600);
    stderrFd = fs.openSync(stderrPath, 'a', 0o600);
  } catch (error) {
    finish(null, null, error);
    return;
  }

  try {
    child = spawn(command, args, {
      cwd: cwd || dir,
      env: env || {},
      shell: false,
      windowsHide: true,
      detached: false,
      stdio: ['ignore', stdoutFd, stderrFd]
    });
  } catch (error) {
    finish(null, null, error);
    return;
  }

  writeJsonAtomic(path.join(dir, 'runner.json'), {
    runnerPid: process.pid,
    runTokenHash: hashToken(runToken),
    jobId,
    projectId,
    startedAt: new Date().toISOString(),
    command: path.basename(command),
    argCount: args.length,
    node: process.version,
    agentPid: child.pid
  });
  log(dir, `agent pid=${child.pid}`);

  arm();
  child.on('error', (error) => finish(null, null, error));
  child.on('close', (code, signal) => finish(code, signal, null));

  const stop = () => {
    killReason = killReason || 'SIGNAL';
    if (child) killTree(child.pid);
    setTimeout(() => { if (!done) finish(null, null, new Error('RUNNER_SIGNALLED')); }, 3000).unref?.();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error) => {
  process.stderr.write(`runner crash: ${error && error.message}\n`);
  process.exit(3);
});
