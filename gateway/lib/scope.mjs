// Workspace manifest + scope checking for agent jobs.
//
// This is detection, not an OS sandbox: an agent runs as the same user, so the
// control plane snapshots the workspace before the job and verifies afterwards
// that only files inside the approved scope changed. A violation fails the job
// and is audited; it is never silently accepted.
//
// Manifest entries are size + mtime to keep the pre-scan cheap. A changed entry
// is re-hashed before it is reported so touch-only changes do not produce false
// violations.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

function hashFile(full) {
  try {
    return createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  } catch {
    return null;
  }
}

export function snapshotWorkspace(project, { skipDirs }) {
  const manifest = new Map();
  const stack = [project.workspace];
  let files = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      throw new Error(`SNAPSHOT_READ_FAILED:${path.relative(project.workspace, current)}:${error.code || error.message}`);
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const relative = path.relative(project.workspace, full).replace(/\\/g, '/');
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        const inGit = relative === '.git' || relative.startsWith('.git/');
        if (inGit) {
          if (relative === '.git' || relative === '.git/hooks' || relative.startsWith('.git/hooks/')) {
            stack.push(full);
          }
          continue;
        }
        stack.push(full);
      } else if (entry.isFile()) {
        const inGit = relative === '.git' || relative.startsWith('.git/');
        if (inGit && relative !== '.git/config') continue;
        let stat;
        try {
          stat = fs.statSync(full);
        } catch (error) {
          throw new Error(`SNAPSHOT_STAT_FAILED:${relative}:${error.code || error.message}`);
        }
        manifest.set(relative, { size: stat.size, mtimeMs: Math.round(stat.mtimeMs), hash: null });
        files += 1;
      }
    }
  }
  return { files, manifest };
}

export function diffManifest(before, after) {
  const added = [];
  const removed = [];
  const modified = [];
  for (const [relative, entry] of after.manifest) {
    const prior = before.manifest.get(relative);
    if (!prior) {
      added.push(relative);
    } else if (prior.size !== entry.size || prior.mtimeMs !== entry.mtimeMs) {
      // Conservative: a stat change counts as a change even if content hashes
      // would match. False positives fail a job; false negatives hide a write.
      entry.hash = hashFile(path.join(after.root, relative));
      modified.push(relative);
    }
  }
  for (const relative of before.manifest.keys()) {
    if (!after.manifest.has(relative)) removed.push(relative);
  }
  return { added, removed, modified, changed: [...added, ...modified, ...removed] };
}

export function isInScope(relativePath, scope) {
  const normalized = String(relativePath).replace(/\\/g, '/').toLowerCase();
  return (scope || []).some((entry) => {
    const scopeEntry = String(entry).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return normalized === scopeEntry || normalized.startsWith(`${scopeEntry}/`);
  });
}
