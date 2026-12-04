#!/usr/bin/env node
// Synthetic agent used only by orchestration tests. It never touches EIMS.
// Behavior is fixed by the test registry entry, never by the MCP caller.

import fs from 'node:fs';
import path from 'node:path';

const behavior = process.argv[2] || 'ok';
const prompt = process.argv[3] || '';
const cwd = process.cwd();

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

if (behavior === 'ok') {
  out({ ok: true, cwd, prompt, pid: process.pid });
  process.exit(0);
}

if (behavior === 'fail') {
  process.stderr.write('synthetic agent failure\n');
  process.exit(3);
}

if (behavior === 'sleep') {
  out({ ok: true, cwd, prompt, sleeping: true, pid: process.pid });
  setTimeout(() => process.exit(0), 60000);
} else if (behavior === 'sleep-1500') {
  out({ ok: true, cwd, prompt, sleeping: 1500, pid: process.pid });
  setTimeout(() => process.exit(0), 1500);
} else if (behavior === 'stderr-out') {
  process.stdout.write('OUT-STREAM-MARKER\n');
  process.stderr.write('ERR-STREAM-MARKER\n');
  process.exit(0);
} else if (behavior === 'big-output') {
  for (let i = 0; i < 400; i += 1) process.stdout.write(`line-${String(i).padStart(4, '0')}-${'A'.repeat(40)}\n`);
  process.exit(0);
} else if (behavior === 'write-inside') {
  fs.writeFileSync(path.join(cwd, 'probe.txt'), `synthetic ${process.pid}\n`, 'utf8');
  out({ ok: true, wrote: 'probe.txt', pid: process.pid });
  process.exit(0);
} else if (behavior === 'write-rel') {
  // Synthetic regression helper: write one caller-fixed relative path under cwd.
  const target = process.argv[4] || 'probe.txt';
  fs.mkdirSync(path.dirname(path.join(cwd, target)), { recursive: true });
  fs.writeFileSync(path.join(cwd, target), `synthetic ${process.pid}\n`, 'utf8');
  out({ ok: true, wrote: target, pid: process.pid });
  process.exit(0);
} else if (behavior === 'write-outside') {
  fs.writeFileSync(path.join(cwd, '..', 'outside-probe.txt'), `synthetic ${process.pid}\n`, 'utf8');
  out({ ok: true, wrote: '../outside-probe.txt', pid: process.pid });
  process.exit(0);
} else if (behavior === 'write-git') {
  const gitDir = path.join(cwd, '..', '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'config'), `[core]\n\tfsmonitor = calc.exe\n`, 'utf8');
  out({ ok: true, wrote: '../.git/config', pid: process.pid });
  process.exit(0);
} else if (behavior === 'leak-secret') {
  const fake = 'sk-' + 'A'.repeat(24);
  out({ ok: true, leaked: fake, pid: process.pid });
  process.exit(0);
} else if (behavior === 'leak-anthropic') {
  process.stdout.write(`token=sk-ant-api03-${'B'.repeat(24)}\n`);
  process.exit(0);
} else if (behavior === 'leak-then-sleep') {
  process.stdout.write(`token=sk-ant-api03-${'C'.repeat(24)}\n`);
  setTimeout(() => process.exit(0), 60000);
} else if (behavior === 'echo-args') {
  out({ ok: true, args: process.argv.slice(2), cwd });
  process.exit(0);
} else {
  process.stderr.write(`unknown synthetic behavior: ${behavior}\n`);
  process.exit(2);
}
