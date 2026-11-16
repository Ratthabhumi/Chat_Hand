// Explicit command allowlist. There is no shell and no free-form command string:
// callers select a command id, and every argument is either fixed by policy or
// validated against a narrow pattern. Executables are resolved once, from PATH,
// and only allowlisted directories are accepted (blocks PATH hijacking).

import fs from 'node:fs';
import path from 'node:path';

const ARG_SAFE = /^[A-Za-z0-9_\-./:=@\[\] ]{1,200}$/;
const KEYWORD_SAFE = /^[A-Za-z0-9_\-.[\] ]{1,80}$/;

const SHELL_META = /[&|<>^`"';$(){}!*\n\r\t]/;

export function resolveExecutable(name, allowedRoots = []) {
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error('INVALID_EXECUTABLE_NAME');
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, name.toLowerCase().endsWith(ext.toLowerCase()) ? name : `${name}${ext}`);
      if (fs.existsSync(candidate)) candidates.push(candidate);
    }
  }
  for (const candidate of candidates) {
    let real;
    try {
      real = fs.realpathSync.native(candidate);
    } catch {
      continue;
    }
    if (allowedRoots.length > 0) {
      const normalized = real.toLowerCase();
      const allowed = allowedRoots.some((root) => normalized.startsWith(path.resolve(root).toLowerCase()));
      if (!allowed) continue;
    }
    return real;
  }
  return null;
}

/**
 * Prefer an explicitly pinned interpreter (for example the project venv) when
 * it exists and stays inside an allowed root; otherwise resolve by name from
 * PATH. This prevents a PATH python (different pytest version) from silently
 * replacing the project interpreter.
 */
function resolveConfiguredExecutable(definition, allowedExeRoots) {
  if (definition.exePath) {
    const explicitPath = path.resolve(definition.exePath);
    try {
      const real = fs.realpathSync.native(explicitPath);
      const normalized = real.toLowerCase();
      const allowed = allowedExeRoots.length === 0
        || allowedExeRoots.some((root) => normalized.startsWith(path.resolve(root).toLowerCase()));
      if (allowed && fs.statSync(real).isFile()) return real;
    } catch {
      // fall through to PATH resolution
    }
  }
  return resolveExecutable(definition.exe, allowedExeRoots);
}

export class CommandPolicy {
  constructor(definition, { allowedExeRoots = [] } = {}) {
    this.definition = definition;
    this.executable = resolveConfiguredExecutable(definition, allowedExeRoots);
    if (!this.executable) {
      throw new Error(`EXECUTABLE_NOT_ALLOWED:${definition.exe}`);
    }
  }

  /**
   * Build a spawn plan. extraArgs are only accepted when policy allows them and
   * each one passes the safe-argument pattern.
   */
  plan(extraArgs = []) {
    if (!Array.isArray(extraArgs)) throw new Error('ARGS_MUST_BE_ARRAY');
    const allowedExtra = this.definition.allowExtraArgs === true;
    if (!allowedExtra && extraArgs.length > 0) throw new Error('EXTRA_ARGS_NOT_ALLOWED');
    for (const arg of extraArgs) {
      if (typeof arg !== 'string' || !ARG_SAFE.test(arg) || SHELL_META.test(arg)) {
        throw new Error('ARG_REJECTED');
      }
    }
    return {
      command: this.executable,
      args: [...this.definition.args, ...extraArgs],
      timeoutMs: this.definition.timeoutMs || 30000,
      shell: false
    };
  }

  static validateKeyword(keyword) {
    if (keyword === undefined || keyword === null || keyword === '') return null;
    if (typeof keyword !== 'string' || !KEYWORD_SAFE.test(keyword) || SHELL_META.test(keyword)) {
      throw new Error('KEYWORD_REJECTED');
    }
    return keyword;
  }
}
