// Workspace path confinement for the Chat_Hand MCP control plane.
//
// This module is the ONLY place that turns a caller-supplied string into a
// filesystem path. It is deliberately strict:
//   - relative paths resolve against the canonical workspace root
//   - ".." segments are rejected outright (no normalization tricks)
//   - UNC, device namespace (\\?\, \\.\), and alternate data stream paths are rejected
//   - the deepest existing ancestor is canonicalized with realpath, so junctions,
//     symlinks and reparse points cannot escape the workspace
//   - the final existing target is canonicalized again before use
//
// Residual risk (documented, not hidden): Windows path resolution is not atomic.
// A reparse point created between validation and open() is a TOCTOU window.
// The control plane mitigates this by re-validating immediately before I/O and by
// refusing to follow any path that has not been canonicalized.

import fs from 'node:fs';
import path from 'node:path';

const NUL = '\u0000';
const DEVICE_PREFIX = /^[\\/]{2}[.?][\\/]/;
const UNC_PREFIX = /^[\\/]{2}[^\\/]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

export function canonicalRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('WORKSPACE_ROOT_REQUIRED');
  }
  const abs = path.resolve(root);
  const real = fs.realpathSync.native(abs);
  const stat = fs.statSync(real);
  if (!stat.isDirectory()) throw new Error('WORKSPACE_ROOT_NOT_DIRECTORY');
  return real;
}

export function isInside(rootReal, candidate) {
  const root = path.resolve(rootReal);
  const target = path.resolve(candidate);
  // Windows filesystem is case-insensitive; comparing lowercased forms is safe
  // for the supported platform and avoids case-variant bypasses.
  const a = root.toLowerCase();
  const b = target.toLowerCase();
  if (a === b) return true;
  const sep = path.sep;
  return b.startsWith(a.endsWith(sep) ? a : a + sep);
}

function deepestExisting(input) {
  let probe = input;
  const tail = [];
  // Bound the walk so a pathological path cannot loop.
  for (let i = 0; i < 256; i += 1) {
    let exists = false;
    try {
      fs.lstatSync(probe);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) return { probe, tail };
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  return { probe: null, tail };
}

/**
 * Resolve a caller-supplied path inside the canonical workspace root.
 * @returns {{ok:true, realPath:string, relative:string} | {ok:false, reason:string}}
 */
export function resolveInside(rootReal, input) {
  const fail = (reason) => ({ ok: false, reason });

  if (typeof input !== 'string' || input.trim() === '') return fail('PATH_REQUIRED');
  if (input.includes(NUL)) return fail('PATH_NUL_BYTE');
  if (DEVICE_PREFIX.test(input)) return fail('PATH_DEVICE_NAMESPACE');
  if (UNC_PREFIX.test(input)) return fail('PATH_UNC_DENIED');

  // Alternate data stream: anything after the drive prefix that still has a colon.
  const withoutDrive = DRIVE_PREFIX.test(input) ? input.slice(2) : input;
  if (withoutDrive.includes(':')) return fail('PATH_ALT_DATA_STREAM');

  const segments = input.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) return fail('PATH_TRAVERSAL_SEGMENT');

  const abs = path.resolve(rootReal, input);
  if (!isInside(rootReal, abs)) return fail('PATH_OUTSIDE_WORKSPACE');

  const { probe, tail } = deepestExisting(abs);
  if (!probe) return fail('PATH_UNRESOLVABLE');

  let realProbe;
  try {
    realProbe = fs.realpathSync.native(probe);
  } catch {
    return fail('PATH_UNRESOLVABLE');
  }
  if (!isInside(rootReal, realProbe)) return fail('PATH_REPARSE_ESCAPE');

  const finalPath = tail.length > 0 ? path.join(realProbe, ...tail) : realProbe;
  if (!isInside(rootReal, finalPath)) return fail('PATH_REPARSE_ESCAPE');

  // Re-canonicalize the final target when it already exists.
  if (tail.length === 0) {
    try {
      const stat = fs.lstatSync(finalPath);
      if (stat.isSymbolicLink()) {
        const resolved = fs.realpathSync.native(finalPath);
        if (!isInside(rootReal, resolved)) return fail('PATH_REPARSE_ESCAPE');
        return { ok: true, realPath: resolved, relative: path.relative(rootReal, resolved) };
      }
    } catch {
      return fail('PATH_UNRESOLVABLE');
    }
  }

  return { ok: true, realPath: finalPath, relative: path.relative(rootReal, finalPath) };
}

function globToRegExp(glob) {
  // Correct glob semantics: a leading "**/" matches zero or more directories,
  // so "**/secrets/**" also denies a top-level "secrets/" directory. A naive
  // ".*\/secrets\/.*" would silently miss the root-level case.
  const normalized = glob.replace(/\\/g, '/');
  let out = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const char = normalized[i];
    if (char === '*') {
      if (normalized[i + 1] === '*') {
        i += 1;
        if (normalized[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

export function buildDenyMatcher(globs = []) {
  const regexes = globs.map(globToRegExp);
  return (relativePath) => {
    const normalized = relativePath.replace(/\\/g, '/');
    return regexes.some((regex) => regex.test(normalized));
  };
}

// Binary/high-risk content sniffing for reads. Keeps tool output text-only.
export function looksBinary(buffer) {
  const sample = buffer.subarray(0, 8192);
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return true;
  }
  return false;
}
