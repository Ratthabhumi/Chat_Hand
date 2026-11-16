import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveStateDir(policy) {
  if (process.env.CHATHAND_STATE_DIR) return path.resolve(process.env.CHATHAND_STATE_DIR);
  return path.join(os.homedir(), 'AppData', 'Local', policy.stateDirName || 'ChatHandControlPlane');
}

export function ensureStateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
