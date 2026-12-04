// Windows process/console adapter for the Agent Monitor.
//
// Start-Process gives the wrapper PowerShell its own visible console. The
// wrapper writes {pid, startedAt, nonce} and holds monitor.lease with
// FileShare.None until the TUI exits; the lease is the ownership proof.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

function powershellPath() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
}

const PS = powershellPath();

function quoteForArgumentList(value) {
  // Start-Process 5.1 joins -ArgumentList with spaces. Wrap each element in a
  // PowerShell single-quoted string that itself contains double quotes, so a
  // path with spaces survives: '"C:\a b\x.ps1"'.
  const inner = String(value).replace(/'/g, "''").replace(/"/g, '""');
  return `'"${inner}"'`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function syncSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createWindowsMonitorAdapter({ launchTimeoutMs = 15000 } = {}) {
  function closeSync(pid, { graceful = true } = {}) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    if (!alive(pid)) return;
    spawnSync('taskkill.exe', ['/PID', String(pid)], { windowsHide: true, timeout: 2500 });
    if (graceful) {
      const started = Date.now();
      while (Date.now() - started < 600) {
        if (!alive(pid)) return;
        syncSleep(100);
      }
    }
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
  }

  return {
    closeSync,

    async spawnVisible({ scriptPath, launcherPath, artifactRoot, pollSeconds, nonce, stateFile, leaseFile }) {
      if (process.platform !== 'win32') throw new Error('MONITOR_VISIBLE_CONSOLE_UNSUPPORTED');
      const args = [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcherPath,
        '-MonitorScript', scriptPath,
        '-StateFile', stateFile,
        '-LeaseFile', leaseFile,
        '-PollSeconds', String(pollSeconds),
        '-Nonce', nonce
      ];
      if (artifactRoot) args.push('-ArtifactRoot', artifactRoot);
      const argumentList = args.map(quoteForArgumentList).join(',');
      const command = `Start-Process -FilePath 'powershell.exe' -ArgumentList @(${argumentList}) -WindowStyle Normal`;
      const launcher = spawn(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
        detached: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let launcherError = '';
      launcher.stderr.on('data', (chunk) => { launcherError += chunk.toString('utf8'); });
      launcher.stdout.on('data', () => {});

      const started = Date.now();
      while (Date.now() - started < launchTimeoutMs) {
        try {
          const record = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          if (Number.isInteger(record.pid) && record.pid > 0) {
            return { pid: record.pid, startTime: record.startedAt || null, leaseFile };
          }
        } catch { /* not written yet */ }
        await delay(250);
      }

      // Timeout cleanup: the wrapper may have started late, so resolve its pid
      // from the state file once more and terminate it before reporting failure.
      try {
        const late = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (Number.isInteger(late.pid)) closeSync(late.pid, { graceful: false });
      } catch { /* no late state */ }
      for (const file of [stateFile, leaseFile]) {
        try { fs.rmSync(file, { force: true }); } catch { /* noop */ }
      }
      throw new Error(`MONITOR_LAUNCH_TIMEOUT:${launcherError.trim().slice(0, 300)}`);
    },

    async close(pid, { graceful = true } = {}) {
      if (!Number.isInteger(pid) || pid <= 0) return;
      if (!alive(pid)) return;
      const first = spawn('taskkill.exe', ['/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        first.on('exit', () => { clearTimeout(timer); resolve(); });
        first.on('error', () => { clearTimeout(timer); resolve(); });
      });
      if (graceful) {
        for (let i = 0; i < 8; i += 1) {
          if (!alive(pid)) return;
          await delay(100);
        }
      }
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    },

    // Lease file is opened by the wrapper with FileShare.None. A sharing
    // violation is the signal; any other rename error is not treated as alive.
    isLeaseHeld(leaseFile) {
      if (!leaseFile || !fs.existsSync(leaseFile)) return false;
      const probe = `${leaseFile}.probe`;
      try {
        fs.renameSync(leaseFile, probe);
      } catch (error) {
        return ['EBUSY', 'EPERM', 'EACCES'].includes(error.code);
      }
      try { fs.renameSync(probe, leaseFile); } catch { /* best effort */ }
      return false;
    }
  };
}
