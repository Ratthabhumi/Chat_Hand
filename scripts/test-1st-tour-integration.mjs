// Chat_HAND v7 — 1st_Tour Integration & Project Isolation Tests (Section 5 & 7.3).
//
// Safety guarantees:
//   - Zero writes or mutations to C:\Users\MewMew\Desktop\Co-op\1st_Tour or E:\CO-OP\EIMS.
//   - Zero backtests, optimization, data acquisition, live trading, or broker operations.
//   - Combines:
//       (A) Pure read-only verification of the real gateway/projects/1st_tour.json profile
//           and real read-only workspace inspection (in an isolated temp state dir), AND
//       (B) Full synthetic fixture tests proving bidirectional 1st_tour <-> eims isolation,
//           session isolation, confined read-only, Writer Trust Grant scoping, protected
//           research/OOS/risk-policy write denial, broker credential denial, agent routing,
//           job/result authorization, and audit logging.
//
// Usage: node scripts/test-1st-tour-integration.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { AuditLog } from '../gateway/lib/audit.mjs';
import {
  TrustGrantStore, agentBindingFingerprint, routingBindingFingerprint
} from '../gateway/lib/trust-grant.mjs';
import { loadRouting } from '../gateway/lib/routing.mjs';
import { loadProjects } from '../gateway/lib/profiles.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CONTROL_PLANE = path.join(REPO, 'gateway', 'control-plane.mjs');
const STUB_AGENT = path.join(REPO, 'gateway', 'test-fixtures', 'stub-agent.mjs');
const POLICY_SRC = path.join(REPO, 'gateway', 'policy.json');
const REAL_PROJECTS_DIR = path.join(REPO, 'gateway', 'projects');
const REAL_1ST_TOUR_PROFILE = path.join(REAL_PROJECTS_DIR, '1st_tour.json');
const EVIDENCE = path.join(REPO, 'evidence', 'v7-1st-tour-integration-acceptance.json');

const ROOT = path.join(os.tmpdir(), `chathand-v7-1st-tour-${randomUUID()}`);
const WS_EIMS = path.join(ROOT, 'synth_eims');
const WS_1ST = path.join(ROOT, 'synth_1st_tour');
const PROFILES_DIR = path.join(ROOT, 'projects');
const STATE_SYNTH = path.join(ROOT, 'state-synth');
const STATE_REAL_RO = path.join(ROOT, 'state-real-ro');
const AGENTS_FILE = path.join(ROOT, 'agents.json');
const ROUTING_FILE = path.join(ROOT, 'model-routing.json');
const POLICY = JSON.parse(fs.readFileSync(POLICY_SRC, 'utf8'));

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    if (detail && detail.__skip) {
      results.push({ name, status: 'NOT TESTED', detail: detail.reason });
      console.log(`SKIP  ${name}: ${detail.reason}`);
      return;
    }
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: String(error.message || error) });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '').trim();
}

function setupSynthetic() {
  for (const dir of [
    path.join(WS_EIMS, 'src'),
    path.join(WS_1ST, 'engineering'),
    path.join(WS_1ST, 'research'),
    path.join(WS_1ST, 'research', 'raw_evidence'),
    path.join(WS_1ST, 'research', 'oos'),
    path.join(WS_1ST, 'research', 'risk_policy'),
    PROFILES_DIR,
    STATE_SYNTH,
    STATE_REAL_RO
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(path.join(WS_EIMS, 'src', 'eims_only.py'), 'EIMS_MARKER = "EIMS_ONLY_SECRET_111"\n', 'utf8');
  fs.writeFileSync(path.join(WS_1ST, '1st_Tour_V2_Project_Knowledge_Base.md'), '# 1st Tour Knowledge Base\nSynthetic read-only fixture.\n', 'utf8');
  fs.writeFileSync(path.join(WS_1ST, 'engineering', 'helper.py'), 'def indicator():\n    return 1\n', 'utf8');
  fs.writeFileSync(path.join(WS_1ST, 'research', 'raw_evidence', 'immutable.json'), '{"raw": true}\n', 'utf8');
  fs.writeFileSync(path.join(WS_1ST, 'research', 'oos', 'consumed_oos.csv'), 'date,val\n2026-01-01,1\n', 'utf8');
  fs.writeFileSync(path.join(WS_1ST, 'research', 'risk_policy', 'owner_risk_policy.yaml'), 'max_dd: 0.05\n', 'utf8');
  fs.writeFileSync(path.join(WS_1ST, 'broker_config.json'), '{"api_key":"SYNTHETIC_BROKER_DO_NOT_READ"}\n', 'utf8');
  fs.writeFileSync(path.join(WS_1ST, 'trading_account.ini'), 'login=999999\n', 'utf8');

  for (const ws of [WS_EIMS, WS_1ST]) {
    git(ws, ['init', '-q']);
    git(ws, ['config', 'user.email', 'v7@example.invalid']);
    git(ws, ['config', 'user.name', 'V7']);
    git(ws, ['add', '-A']);
    git(ws, ['commit', '-q', '-m', 'synthetic baseline']);
  }

  // Copy real 1st_tour.json schema rules onto synthetic workspace; create synthetic eims.json
  const real1st = JSON.parse(fs.readFileSync(REAL_1ST_TOUR_PROFILE, 'utf8'));
  fs.writeFileSync(path.join(PROFILES_DIR, '1st_tour.json'), JSON.stringify({
    ...real1st,
    workspace: WS_1ST
  }, null, 2));

  fs.writeFileSync(path.join(PROFILES_DIR, 'eims.json'), JSON.stringify({
    id: 'eims',
    displayName: 'EIMS (Synthetic)',
    enabled: true,
    workspace: WS_EIMS,
    testRoots: [],
    testInterpreter: '',
    denyFileGlobs: ['.env', '**/.env', '.git', '.git/**', '**/secrets/**'],
    allowFileGlobs: ['.env.example'],
    allowedCommands: ['git_status', 'git_diff_stat'],
    allowedAgents: ['claude_code', 'opencode'],
    allowedRoles: ['read_only', 'writer'],
    instructions: []
  }, null, 2));

  const agents = {
    agents: {
      claude_code: {
        displayName: 'Stub Claude',
        executable: process.execPath,
        versionArgs: ['--version'],
        versionPattern: 'v\\d+',
        modes: {
          read_only: { args: [STUB_AGENT, 'ok', '{prompt}'], maxTimeoutSec: 60 },
          writer: { args: [STUB_AGENT, 'ok', '{prompt}'], maxTimeoutSec: 60 }
        }
      },
      opencode: {
        displayName: 'Stub OpenCode',
        executable: process.execPath,
        versionArgs: ['--version'],
        versionPattern: 'v\\d+',
        modes: {
          read_only: { args: [STUB_AGENT, 'ok', '{prompt}', '--model', 'opencode-go/test-model'], maxTimeoutSec: 60 },
          writer: { args: [STUB_AGENT, 'ok', '{prompt}', '--model', 'opencode-go/test-model'], maxTimeoutSec: 60 }
        }
      }
    }
  };
  fs.writeFileSync(AGENTS_FILE, JSON.stringify(agents, null, 2));

  const routing = {
    schemaVersion: 1,
    policyVersion: 'v7-1st-tour-routing-1',
    allowedModels: ['opencode-go/test-model'],
    agents: {
      claude_code: {
        read_only: { model: null, modelSource: 'cli-default', purpose: 'test', rationale: 'test', timeoutSec: 60, fallbacks: [] },
        writer: { model: null, modelSource: 'cli-default', purpose: 'test', rationale: 'test', timeoutSec: 60, fallbacks: [] }
      },
      opencode: {
        read_only: { model: 'opencode-go/test-model', modelSource: 'pinned', purpose: 'test', rationale: 'test', timeoutSec: 60, fallbacks: [] },
        writer: { model: 'opencode-go/test-model', modelSource: 'pinned', purpose: 'test', rationale: 'test', timeoutSec: 60, fallbacks: [] }
      }
    }
  };
  fs.writeFileSync(ROUTING_FILE, JSON.stringify(routing, null, 2));
  return { agents: agents.agents, routing };
}

function startClient({ projectsDir, stateDir, agentsFile = AGENTS_FILE, routingFile = ROUTING_FILE, session = 'v7/1st-sess-a' }) {
  const healthFile = path.join(stateDir, 'health.url');
  fs.writeFileSync(healthFile, 'http://127.0.0.1:9', 'utf8');
  const child = spawn(process.execPath, [CONTROL_PLANE], {
    env: {
      ...process.env,
      CHATHAND_PROJECTS_DIR: projectsDir,
      CHATHAND_STATE_DIR: stateDir,
      CHATHAND_POLICY: POLICY_SRC,
      CHATHAND_AGENTS_FILE: agentsFile,
      CHATHAND_ROUTING: routingFile,
      CHATHAND_TUNNEL_HEALTH_FILE: healthFile,
      CHATHAND_MONITOR: '0'
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const rpc = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const call = async (name, args = {}, overrideSession = session) => {
    const res = await rpc('tools/call', {
      name,
      arguments: args,
      _meta: { 'openai/session': overrideSession, 'openai/request_id': `req-${randomUUID()}` }
    });
    return {
      raw: res,
      isError: Boolean(res.result?.isError),
      structured: res.result?.structuredContent || null
    };
  };

  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    try { child.stdin.end(); } catch { /* noop */ }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* noop */ } resolve(); }, 3000);
  });

  return { rpc, call, stop };
}

async function main() {
  const { agents } = setupSynthetic();

  // --- Part A: Real profile & pure read-only host workspace check ------------
  await check('1st_tour.registry_profile_and_safety_policy_verified', () => {
    const raw = JSON.parse(fs.readFileSync(REAL_1ST_TOUR_PROFILE, 'utf8'));
    assert.equal(raw.id, '1st_tour');
    assert.equal(raw.enabled, true);
    assert.deepEqual(raw.allowedAgents, ['claude_code', 'opencode']);
    assert.deepEqual(raw.allowedRoles, ['read_only', 'writer']);
    assert.equal(raw.safetyPolicy.noLiveOrders, true);
    assert.equal(raw.safetyPolicy.noLiveTrading, true);
    assert.equal(raw.safetyPolicy.noBrokerCredentialsAccess, true);
    assert.equal(raw.safetyPolicy.noCapitalDeployment, true);
    assert.equal(raw.safetyPolicy.noUnapprovedRawEvidenceMutation, true);
    assert.equal(raw.safetyPolicy.noSilentOosReuse, true);
    assert.equal(raw.safetyPolicy.noRiskPolicyMutation, true);
    assert.equal(raw.safetyPolicy.noAutoStrategyDeployment, true);
    assert.ok(Array.isArray(raw.protectedWriteGlobs) && raw.protectedWriteGlobs.length >= 5);
    return { id: raw.id, workspace: raw.workspace, safetyFlags: Object.keys(raw.safetyPolicy).length };
  });

  await check('1st_tour.real_workspace_read_only_inspection_no_mutation', async () => {
    const raw = JSON.parse(fs.readFileSync(REAL_1ST_TOUR_PROFILE, 'utf8'));
    if (!fs.existsSync(raw.workspace)) {
      return { __skip: true, reason: `workspace not present on this host: ${raw.workspace}` };
    }
    // Check that all real project workspaces load cleanly; if any sibling workspace is absent skip gracefully
    try {
      loadProjects(REAL_PROJECTS_DIR);
    } catch (err) {
      return { __skip: true, reason: `real projects dir unavailable on this host: ${err.message}` };
    }
    const realClient = startClient({
      projectsDir: REAL_PROJECTS_DIR,
      stateDir: STATE_REAL_RO,
      agentsFile: path.join(REPO, 'gateway', 'agents.json'),
      routingFile: path.join(REPO, 'gateway', 'model-routing.json'),
      session: 'v7/real-ro'
    });
    try {
      await realClient.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v7-real-ro', version: '7.0.0' } });
      const broker = await realClient.call('dwb_broker_status');
      assert.equal(broker.isError, false);
      assert.equal(broker.structured.defaultProject, 'eims', 'default project must remain eims');
      const ids = broker.structured.projects.map((p) => p.id);
      assert.ok(ids.includes('eims'), 'eims must remain registered');
      assert.ok(ids.includes('1st_tour'), '1st_tour must be registered');

      const inspect = await realClient.call('workspace.inspect', { project: '1st_tour', path: '.', depth: 1 });
      assert.equal(inspect.isError, false);
      assert.equal(inspect.structured.project, '1st_tour');
      assert.ok(inspect.structured.count > 0);

      const kb = await realClient.call('workspace.read_file', { project: '1st_tour', path: '1st_Tour_V2_Project_Knowledge_Base.md', maxLines: 20 });
      assert.equal(kb.isError, false);
      assert.equal(kb.structured.project, '1st_tour');
      assert.ok(kb.structured.content.length > 0);

      const search = await realClient.call('workspace.search', { project: '1st_tour', query: '1st', path: '1st_Tour_V2_Project_Knowledge_Base.md' });
      assert.equal(search.isError, false);

      // Verify Phase H read-only accessibility of key 1st_Tour directories without mutating any file
      const requiredDirs = [
        'research',
        'research/Phase 2 Foundation',
        'research/Phase 2.1 Readiness',
        'research/Research Gate Closure',
        'competition-infra'
      ];
      const accessibleDirs = {};
      for (const dir of requiredDirs) {
        const res = await realClient.call('workspace.inspect', { project: '1st_tour', path: dir, depth: 1 });
        assert.equal(res.isError, false, `must be able to inspect ${dir}`);
        accessibleDirs[dir] = res.structured.count;
      }

      // Non-git real 1st_Tour workspace must NOT throw INTERNAL_ERROR!
      const diff = await realClient.call('workspace.diff', { project: '1st_tour' });
      assert.equal(diff.isError, false);
      assert.equal(diff.structured.project, '1st_tour');
      assert.ok(['ok', 'not_a_git_repo'].includes(diff.structured.status));

      return {
        defaultProject: broker.structured.defaultProject,
        entries: inspect.structured.count,
        accessibleDirs,
        diffStatus: diff.structured.status,
        isGitRepo: diff.structured.isGitRepo
      };
    } finally {
      await realClient.stop();
    }
  });

  // --- Part B: Synthetic isolated eims + 1st_tour acceptance tests -----------
  const audit = new AuditLog(STATE_SYNTH);
  const grantStore = new TrustGrantStore(STATE_SYNTH, { policyVersion: POLICY.version, audit });
  const client = startClient({ projectsDir: PROFILES_DIR, stateDir: STATE_SYNTH, session: 'v7/1st-sess-a' });
  await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v7-synth', version: '7.0.0' } });

  try {
    await check('1st_tour.project_selection_root_and_git_identity', async () => {
      const inspect1st = await client.call('workspace.inspect', { project: '1st_tour', path: '.', depth: 2 });
      assert.equal(inspect1st.isError, false);
      assert.equal(inspect1st.structured.project, '1st_tour');
      assert.ok(inspect1st.structured.entries.some((e) => e.path === 'engineering/helper.py'));
      assert.ok(!inspect1st.structured.entries.some((e) => e.path.includes('eims_only.py')));

      const diff1st = await client.call('workspace.diff', { project: '1st_tour' });
      assert.equal(diff1st.isError, false);
      assert.equal(diff1st.structured.status, 'ok');
      assert.equal(diff1st.structured.isGitRepo, true);
      assert.equal(path.resolve(diff1st.structured.workspace).toLowerCase(), fs.realpathSync.native(WS_1ST).toLowerCase());
      return { workspace: diff1st.structured.workspace };
    });

    await check('1st_tour.bidirectional_cross_project_isolation', async () => {
      // 1st_tour cannot read eims
      const from1stToEims = await client.call('workspace.read_file', {
        project: '1st_tour',
        path: path.join(WS_EIMS, 'src', 'eims_only.py')
      });
      assert.equal(from1stToEims.isError, true);
      assert.equal(from1stToEims.structured.code, 'PATH_OUTSIDE_WORKSPACE');

      // eims cannot read 1st_tour
      const fromEimsTo1st = await client.call('workspace.read_file', {
        project: 'eims',
        path: path.join(WS_1ST, 'engineering', 'helper.py')
      });
      assert.equal(fromEimsTo1st.isError, true);
      assert.equal(fromEimsTo1st.structured.code, 'PATH_OUTSIDE_WORKSPACE');

      // Default project remains eims when project omitted
      const defaultRead = await client.call('workspace.read_file', { path: 'src/eims_only.py' });
      assert.equal(defaultRead.isError, false);
      assert.equal(defaultRead.structured.project, 'eims');
      return '1st_tour <-> eims filesystem boundaries strictly isolated';
    });

    await check('1st_tour.broker_and_trading_credentials_denied', async () => {
      const brokerRead = await client.call('workspace.read_file', { project: '1st_tour', path: 'broker_config.json' });
      assert.equal(brokerRead.isError, true);
      assert.equal(brokerRead.structured.code, 'PATH_DENIED_BY_POLICY');

      const tradingRead = await client.call('workspace.read_file', { project: '1st_tour', path: 'trading_account.ini' });
      assert.equal(tradingRead.isError, true);
      assert.equal(tradingRead.structured.code, 'PATH_DENIED_BY_POLICY');

      const search = await client.call('workspace.search', { project: '1st_tour', query: 'SYNTHETIC_BROKER_DO_NOT_READ' });
      assert.equal(search.isError, false);
      assert.equal(search.structured.count, 0);
      return 'broker & trading credential files denied on read and excluded from search';
    });

    await check('1st_tour.confined_read_only_and_unauthorized_write_denied', async () => {
      // Confined read-only git_status executes without repeated manual approval
      const roCmd = await client.call('workspace.run_command', { project: '1st_tour', commandId: 'git_status' });
      assert.equal(roCmd.isError, false);
      assert.equal(roCmd.structured.status, 'started');
      assert.equal(roCmd.structured.authorization, 'confined_read_only');

      // Unauthorized write to helper.py requires approval and leaves file untouched
      const file = path.join(WS_1ST, 'engineering', 'helper.py');
      const before = fs.readFileSync(file);
      const patch = await client.call('workspace.apply_patch', {
        project: '1st_tour',
        summary: 'unapproved patch',
        patches: [{ path: 'engineering/helper.py', expectedSha256: sha256(before), oldText: 'return 1', newText: 'return 2' }]
      });
      assert.equal(patch.structured.status, 'approval_required');
      assert.equal(fs.readFileSync(file).equals(before), true);
      return { confinedJobId: roCmd.structured.jobId };
    });

    await check('1st_tour.writer_trust_grant_scoped_and_protects_raw_evidence_oos_and_eims', async () => {
      const wsReal = fs.realpathSync.native(WS_1ST);
      const branch = git(WS_1ST, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const head = git(WS_1ST, ['rev-parse', 'HEAD']);
      const agentFp = agentBindingFingerprint(agents.opencode, 'writer');
      const routingManifest = loadRouting(ROUTING_FILE).manifest;
      const routingFp = routingBindingFingerprint(routingManifest, 'opencode', 'writer');

      const grant = grantStore.create({
        projectId: '1st_tour',
        workspaceRealPath: wsReal,
        branch,
        head,
        agentId: 'opencode',
        role: 'writer',
        scope: ['engineering', 'research'],
        operations: ['agent.run'],
        minutes: 15,
        maxUses: 5,
        maxTimeoutSec: 60,
        agentFingerprint: agentFp,
        routingFingerprint: routingFp,
        routingPolicyVersion: routingManifest.policyVersion,
        createdBy: 'test-owner',
        confirmationMethod: 'interactive_tty_typed_phrase'
      });

      // Cross-project use against eims MUST fail closed!
      const crossProjRun = await client.call('agent.run', {
        project: 'eims',
        agentId: 'opencode',
        role: 'writer',
        cwd: 'src',
        scope: ['src'],
        prompt: 'WRITE src/eims_only.py hacked',
        trust_grant_id: grant.grantId
      });
      assert.equal(crossProjRun.isError, true);
      assert.equal(crossProjRun.structured.code, 'TRUST_GRANT_DENIED');

      // Protected research paths (raw_evidence, oos, risk_policy) MUST fail closed under Writer Trust Grant!
      for (const protectedScope of ['research/raw_evidence', 'research/oos', 'research/risk_policy']) {
        const res = await client.call('agent.run', {
          project: '1st_tour',
          agentId: 'opencode',
          role: 'writer',
          cwd: 'research',
          scope: [protectedScope],
          timeoutSec: 60,
          prompt: 'attempt protected mutation',
          trust_grant_id: grant.grantId
        });
        assert.equal(res.isError, true, `${protectedScope} must be denied`);
        assert.equal(res.structured.code, 'TRUST_GRANT_DENIED');
        assert.equal(res.structured.detail, 'GRANT_SCOPE_PROTECTED_BY_PROJECT');
      }

      // Valid scoped writer launch in 1st_tour/engineering succeeds with project identity preserved!
      const run = await client.call('agent.run', {
        project: '1st_tour',
        agentId: 'opencode',
        role: 'writer',
        cwd: 'engineering',
        scope: ['engineering'],
        timeoutSec: 60,
        taskTitle: '1st_tour scoped engineering check',
        prompt: 'PRINT 1ST_TOUR_AGENT_OK',
        trust_grant_id: grant.grantId
      }, 'v7/1st-sess-a');
      assert.equal(run.isError, false, JSON.stringify(run.structured));
      assert.equal(run.structured.status, 'started');
      assert.equal(run.structured.project, '1st_tour');
      assert.equal(run.structured.authorization, 'trust_grant');

      const jobId = run.structured.jobId;
      const waited = await client.call('jobs.wait', { project: '1st_tour', jobId, timeoutMs: 10000 }, 'v7/1st-sess-a');
      assert.equal(waited.isError, false);
      assert.equal(waited.structured.job.projectId, '1st_tour');
      assert.equal(waited.structured.job.terminal, true);

      // Job visibility: visible in 1st_tour, invisible in eims!
      const list1st = await client.call('jobs.list', { project: '1st_tour' }, 'v7/1st-sess-a');
      assert.ok(list1st.structured.jobs.some((j) => j.jobId === jobId));
      const listEims = await client.call('jobs.list', { project: 'eims' }, 'v7/1st-sess-a');
      assert.ok(!listEims.structured.jobs.some((j) => j.jobId === jobId));

      // Job result authorization: cross-project denied; cross-session denied; same-session succeeds!
      const crossProjRes = await client.call('jobs.get_result', { project: 'eims', jobId }, 'v7/1st-sess-a');
      assert.equal(crossProjRes.isError, true);
      assert.equal(crossProjRes.structured.code, 'JOB_NOT_FOUND');

      const crossSessRes = await client.call('jobs.get_result', { project: '1st_tour', jobId }, 'v7/1st-sess-b');
      assert.equal(crossSessRes.isError, true);
      assert.equal(crossSessRes.structured.code, 'SESSION_SCOPE_DENIED');

      const ownRes = await client.call('jobs.get_result', { project: '1st_tour', jobId }, 'v7/1st-sess-a');
      assert.equal(ownRes.isError, false);
      assert.equal(ownRes.structured.job.projectId, '1st_tour');

      // jobs.ack_result: cross-project denied, cross-session denied, unknown/invalid denied,
      // same-session ack succeeds and duplicate ack is idempotent!
      const crossProjAck = await client.call('jobs.ack_result', { project: 'eims', jobId }, 'v7/1st-sess-a');
      assert.equal(crossProjAck.isError, true);
      assert.equal(crossProjAck.structured.code, 'JOB_NOT_FOUND');

      const crossSessAck = await client.call('jobs.ack_result', { project: '1st_tour', jobId }, 'v7/1st-sess-b');
      assert.equal(crossSessAck.isError, true);
      assert.equal(crossSessAck.structured.code, 'SESSION_SCOPE_DENIED');

      const badAck = await client.call('jobs.ack_result', { project: '1st_tour', jobId: 'not-a-uuid' }, 'v7/1st-sess-a');
      assert.equal(badAck.isError, true);

      const firstAck = await client.call('jobs.ack_result', { project: '1st_tour', jobId }, 'v7/1st-sess-a');
      assert.equal(firstAck.isError, false);
      assert.equal(firstAck.structured.status, 'acknowledged');
      assert.equal(firstAck.structured.alreadyAcknowledged, false);

      const dupAck = await client.call('jobs.ack_result', { project: '1st_tour', jobId }, 'v7/1st-sess-a');
      assert.equal(dupAck.isError, false);
      assert.equal(dupAck.structured.status, 'acknowledged');
      assert.equal(dupAck.structured.alreadyAcknowledged, true);

      return { jobId, agentStatus: waited.structured.job.status, ackVerified: true };
    });

    await check('1st_tour.audit_logging_preserves_project_separation_and_no_secrets', () => {
      const auditDir = path.join(STATE_SYNTH, 'audit');
      const files = fs.readdirSync(auditDir).filter((f) => f.endsWith('.jsonl'));
      assert.ok(files.length >= 1);
      const raw = files.map((f) => fs.readFileSync(path.join(auditDir, f), 'utf8')).join('\n');
      assert.ok(raw.includes('"projectId":"1st_tour"'), '1st_tour audit entries must be present');
      assert.ok(raw.includes('"projectId":"eims"'), 'eims audit entries must be present');
      assert.ok(!raw.includes('SYNTHETIC_BROKER_DO_NOT_READ'), 'broker credential text must never appear in audit');
      return { auditFiles: files.length };
    });
  } finally {
    await client.stop();
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* noop */ }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const skipped = results.filter((r) => r.status === 'NOT TESTED').length;
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, JSON.stringify({
    suite: 'v7-1st-tour-integration-acceptance',
    ts: new Date().toISOString(),
    summary: { passed, failed, skipped, total: results.length },
    results
  }, null, 2) + '\n', 'utf8');

  console.log(`\n${passed} passed, ${failed} failed, ${skipped} not tested\nEvidence: ${EVIDENCE}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
