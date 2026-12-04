// Model-routing policy tests: no network, no credits, no LLM calls.
//
// Covers the manifest schema, argv/manifest consistency, allowlist enforcement,
// and the gateway wiring that must refuse a drifting launch *before* creating an
// approval request.
//
// Usage: node scripts/test-agent-routing.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { loadRouting, checkRouting, extractModel, readPreflight } from '../gateway/lib/routing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const REGISTRY = path.join(REPO, 'gateway', 'agents.json');
const MANIFEST = path.join(REPO, 'gateway', 'model-routing.json');
const EVIDENCE = path.join(REPO, 'evidence', 'v6-agent-routing-tests.json');

const ROOT = path.join(os.tmpdir(), `chathand-routing-${randomUUID()}`);
const STATE = path.join(ROOT, 'state');
const PROFILES = path.join(ROOT, 'projects');
const WORK = path.join(ROOT, 'work');

const results = [];
function check(name, fn) {
  return Promise.resolve().then(fn).then((detail) => {
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  }).catch((error) => {
    results.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  });
}

const baseManifest = () => JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const baseRegistry = () => JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));

function writeTemp(name, value) {
  const file = path.join(ROOT, name);
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
  return file;
}

function startPlane(registryFile, manifestFile, preflightFile) {
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: {
      ...process.env,
      CHATHAND_STATE_DIR: STATE,
      CHATHAND_PROJECTS_DIR: PROFILES,
      CHATHAND_AGENTS_FILE: registryFile,
      CHATHAND_ROUTING: manifestFile,
      CHATHAND_ROUTING_PREFLIGHT: preflightFile || path.join(ROOT, 'missing-preflight.json'),
      CHATHAND_PROJECT: 'alpha'
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  child.stderr.on('data', () => {});
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout ${method}`)); }, 30000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (name, args) => {
    const message = await rpc('tools/call', { name, arguments: args, _meta: { 'openai/session': 'routing-test' } });
    if (message.error) return { isError: true, structured: { code: message.error.message } };
    const result = message.result || {};
    return { isError: result.isError === true, structured: result.structuredContent || {} };
  };
  return { rpc, call, stop: async () => { try { child.stdin.end(); } catch { /* noop */ } await new Promise((r) => setTimeout(r, 150)); try { child.kill(); } catch { /* noop */ } } };
}

async function main() {
  for (const dir of [STATE, PROFILES, WORK]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(PROFILES, 'alpha.json'), JSON.stringify({
    id: 'alpha', displayName: 'alpha', enabled: true, workspace: WORK,
    testRoots: ['tests'], denyFileGlobs: ['.env'], allowFileGlobs: [],
    allowedCommands: [], allowedAgents: ['opencode', 'claude_code'], allowedRoles: ['read_only', 'writer']
  }), 'utf8');

  try {
    await check('manifest.shipped_is_valid', async () => {
      const loaded = loadRouting(MANIFEST);
      assert.equal(loaded.ok, true, loaded.errors.join('; '));
      assert.equal(loaded.manifest.enforcement.outputTokenCap, 'unsupported');
      return { policyVersion: loaded.manifest.policyVersion, allowed: loaded.manifest.allowedModels.length };
    });

    await check('manifest.invalid_schema_fails_closed', async () => {
      const bad = baseManifest();
      bad.schemaVersion = 2;
      const file = writeTemp('bad-schema.json', bad);
      const loaded = loadRouting(file);
      assert.equal(loaded.ok, false);
      assert.equal(loaded.manifest, null);
      return loaded.errors[0];
    });

    await check('manifest.rejects_model_without_source', async () => {
      const bad = baseManifest();
      delete bad.agents.opencode.writer.modelSource;
      const loaded = loadRouting(writeTemp('no-source.json', bad));
      assert.equal(loaded.ok, false);
      return loaded.errors.find((e) => e.includes('modelSource')) || loaded.errors[0];
    });

    await check('argv.pinned_model_matches_manifest', async () => {
      const manifest = loadRouting(MANIFEST).manifest;
      const args = ['run', '--agent', 'build', '--model', 'opencode-go/deepseek-v4.1-flash', '--format', 'default', '{prompt}'];
      assert.equal(extractModel(args), 'opencode-go/deepseek-v4.1-flash');
      const result = checkRouting(manifest, 'opencode', 'writer', args);
      assert.equal(result.ok, true, result.detail);
      return { model: result.model, provider: result.provider };
    });

    await check('argv.missing_model_is_mismatch', async () => {
      const manifest = loadRouting(MANIFEST).manifest;
      const result = checkRouting(manifest, 'opencode', 'writer', ['run', '--agent', 'build', '--format', 'default', '{prompt}']);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_ROUTING_MISMATCH');
      return result.detail;
    });

    await check('argv.different_model_is_drift', async () => {
      const manifest = loadRouting(MANIFEST).manifest;
      const result = checkRouting(manifest, 'opencode', 'writer', ['run', '--model', 'openrouter/qwen4-max', '{prompt}']);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_ROUTING_MISMATCH');
      return result.detail;
    });

    await check('argv.prompt_injected_model_is_rejected', async () => {
      const manifest = loadRouting(MANIFEST).manifest;
      const template = baseRegistry().agents.opencode.modes.writer.args;
      const resolved = template.map((arg) => (arg === '{prompt}' ? '--model=openrouter/qwen4-max' : arg));
      const result = checkRouting(manifest, 'opencode', 'writer', resolved, template);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_ROUTING_MISMATCH');
      return result.detail;
    });

    await check('argv.duplicate_model_flags_rejected', async () => {
      const manifest = loadRouting(MANIFEST).manifest;
      const template = baseRegistry().agents.opencode.modes.writer.args;
      const result = checkRouting(manifest, 'opencode', 'writer',
        [...template, '--model', 'opencode-go/deepseek-v4.1-flash'], template);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_ROUTING_MISMATCH');
      return result.detail;
    });

    await check('argv.short_model_flag_recognized', async () => {
      const manifest = loadRouting(MANIFEST).manifest;
      const result = checkRouting(manifest, 'opencode', 'writer',
        ['run', '-m', 'opencode-go/deepseek-v4.1-flash', '{prompt}']);
      assert.equal(result.ok, true, result.detail);
      return result.model;
    });

    await check('preflight.flat_file_with_bom_is_read', async () => {
      const file = path.join(ROOT, 'verified.json');
      fs.writeFileSync(file, '\uFEFF' + JSON.stringify({
        observedUtc: '2026-11-17T00:00:00Z', policyVersion: '2026-11-17.1',
        preflightPassed: true, liveSmoke: 'not-run'
      }), 'utf8');
      const fresh = readPreflight(file, '2026-11-17.1');
      assert.equal(fresh.passed, true, JSON.stringify(fresh));
      const stale = readPreflight(file, 'older-policy');
      assert.equal(stale.passed, false);
      assert.equal(stale.stale, true);
      return 'BOM stripped, policy version checked';
    });

    await check('argv.non_allowlisted_model_rejected', async () => {
      const manifest = loadRouting(MANIFEST).manifest;
      manifest.agents.opencode.writer.model = 'opencode-go/not-on-the-list';
      const result = checkRouting(manifest, 'opencode', 'writer', ['run', '--model', 'opencode-go/not-on-the-list', '{prompt}']);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_NOT_ALLOWED');
      return result.code;
    });

    await check('cli_default_agent_must_not_pin_model', async () => {
      const manifest = loadRouting(MANIFEST).manifest;
      const ok = checkRouting(manifest, 'claude_code', 'writer', ['-p', '{prompt}']);
      assert.equal(ok.ok, true);
      const bad = checkRouting(manifest, 'claude_code', 'writer', ['-p', '{prompt}', '--model', 'x/y']);
      assert.equal(bad.ok, false);
      assert.equal(bad.code, 'MODEL_ROUTING_MISMATCH');
      return 'cli-default pinned is a mismatch';
    });

    // ---- gateway wiring: the refusal must happen before any approval exists ----
    const registryDrift = baseRegistry();
    registryDrift.agents.opencode.modes.writer.args = ['run', '--agent', 'build', '--format', 'default', '{prompt}'];
    const driftFile = writeTemp('registry-drift.json', registryDrift);

    let plane = startPlane(driftFile, MANIFEST);
    try {
      await plane.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'routing', version: '1' } });
      await check('gateway.drift_refused_before_approval', async () => {
        const res = await plane.call('agent.run', { project: 'alpha', agentId: 'opencode', role: 'writer', prompt: 'x', cwd: '.', scope: ['work'] });
        assert.equal(res.isError, true);
        assert.equal(res.structured.code, 'MODEL_ROUTING_MISMATCH');
        assert.equal(res.structured.approvalId, undefined, 'no approval may be created for a routing failure');
        return res.structured.code;
      });
      await check('gateway.list_exposes_routing', async () => {
        const res = await plane.call('agent.list', {});
        assert.equal(res.isError, false);
        const agent = res.structured.agents.find((item) => item.agentId === 'opencode');
        assert.equal(agent.routingValid, true);
        assert.equal(agent.routing.writer.allowlisted, false);
        assert.equal(agent.routing.writer.routingConsistent, false);
        assert.equal(agent.routing.read_only.model, 'opencode-go/deepseek-v4.1-flash');
        assert.equal(agent.routing.read_only.allowlisted, true);
        assert.equal(agent.routing.writer.outputTokenCap, 'unsupported');
        const claude = res.structured.agents.find((item) => item.agentId === 'claude_code');
        assert.equal(claude.routing.read_only.allowlisted, null, 'cli-default must not claim allowlisted');
        return { policy: res.structured.routing.policyVersion, preflight: res.structured.routing.preflight.passed };
      });
      await check('gateway.flag_shaped_prompt_rejected', async () => {
        const res = await plane.call('agent.run', {
          project: 'alpha', agentId: 'opencode', role: 'read_only', cwd: '.',
          prompt: '--model=openrouter/qwen4-max'
        });
        assert.equal(res.isError, true);
        assert.equal(res.structured.code, 'PROMPT_REJECTED');
        return res.structured.code;
      });
    } finally {
      await plane.stop();
    }

    // Real preflight evidence must be readable (BOM + flat shape) and reported.
    const verifiedPath = path.join(REPO, 'gateway', 'model-routing.verified.json');
    if (fs.existsSync(verifiedPath)) {
      plane = startPlane(REGISTRY, MANIFEST, verifiedPath);
      try {
        await plane.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'routing', version: '1' } });
        await check('gateway.reports_real_preflight_evidence', async () => {
          const res = await plane.call('agent.list', {});
          assert.equal(res.isError, false);
          assert.equal(res.structured.routing.preflight.passed, true, JSON.stringify(res.structured.routing.preflight));
          assert.ok(res.structured.routing.preflight.verifiedAt, 'verifiedAt must be reported');
          return res.structured.routing.preflight;
        });
      } finally {
        await plane.stop();
      }
    }

    const badManifest = baseManifest();
    badManifest.schemaVersion = 9;
    const badManifestFile = writeTemp('runtime-bad-manifest.json', badManifest);
    plane = startPlane(REGISTRY, badManifestFile);
    try {
      await plane.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'routing', version: '1' } });
      await check('gateway.invalid_manifest_refuses_all_launches', async () => {
        const res = await plane.call('agent.run', { project: 'alpha', agentId: 'opencode', role: 'read_only', prompt: 'x', cwd: '.' });
        assert.equal(res.isError, true);
        assert.equal(res.structured.code, 'MODEL_CONFIG_INVALID');
        return res.structured.code;
      });
    } finally {
      await plane.stop();
    }
  } finally {
    const passed = results.filter((item) => item.status === 'PASS').length;
    const failed = results.filter((item) => item.status === 'FAIL').length;
    const evidence = {
      version: 'v6',
      observedUtc: new Date().toISOString(),
      stage: 'agent-model-routing-tests',
      note: 'No LLM call, no network, no credits spent.',
      summary: { total: results.length, passed, failed },
      checks: results
    };
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* noop */ }
    console.log(`\n${passed} passed, ${failed} failed`);
    console.log(`Evidence: ${EVIDENCE}`);
    if (failed > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('Harness crashed:', error);
  process.exitCode = 1;
});
