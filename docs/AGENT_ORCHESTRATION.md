# DWB Agent Orchestration (V5)

The control plane can launch one approved agent on one task, inside one project
profile, under local approval, with role enforcement, single-writer locks,
persistent jobs, cancellation, and audit.

It does not expose a general shell or an arbitrary executable.

## Verified agents

| Agent | Status | Notes |
|---|---|---|
| Claude Code | **PASS (read_only)** | 2.1.323, headless `-p`, allowlisted tools, 69 s smoke, exit 0, no workspace change |
| OpenCode | **PASS (read_only)** | 2.3.0, `run --agent plan`, 16 s smoke, exit 0, no workspace change |
| Codex | **BLOCKED** | no CLI on PATH; the Windows app is not a verified headless CLI |

Writer mode exists and is enforced, but only the synthetic harness exercised it
in this run. Do not claim a real writer agent until one is verified.

## Tool surface added

| Tool | Approval | Purpose |
|---|---|---|
| `agent.list` | no | registry + live executable/version health |
| `agent.run` | **yes** | launch one agent (agentId, prompt, cwd, role, scope, timeout) |
| `agent.cancel` | no | terminate a job tree and release its lock |

All workspace tools are now project-aware (`project` argument, default `eims`).

## Agent registry

`gateway/agents.json` ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â configuration only, never caller input.

- `executable`, `versionArgs`, `versionPattern` ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ availability check
- `modes.read_only` / `modes.writer` ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ fixed argv template (`{prompt}` is one argv
  element; no shell)
- `maxTimeoutSec`

An agent is usable only when the executable exists and its version probe exits 0
and matches the pattern. Missing or failed agents are rejected before an approval
is created.

## Approval

`agent.run` returns `approval_required`. The local human runs
`gateway/approve.mjs <id> --approve`; the identical call with `approval_id` runs
once.

The payload hash binds: project, agent, task id (deterministic when omitted),
prompt, cwd, role, scope, timeout. Any change invalidates the approval. Replay,
expiry, and cross-project reuse are rejected.

## Role enforcement

**read_only**
- cannot pass a scope
- cannot use patch/write tools
- after the job, any workspace change fails the job (`SCOPE_VIOLATION`) and is
  audited

**writer**
- must declare a non-empty scope
- must acquire the single-writer lock
- changes outside the scope fail the job and are audited
- the lock is released only after the process tree is reaped

**Limitation:** the agent runs as the same OS user. This is a policy boundary plus
post-job detection, not an OS sandbox. A determined agent process could write and
then restore a file; the manifest would not see it. Treat DWB as an execution
control plane, not a security sandbox.

## Locks

`gateway/lib/locks.mjs` ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â one lock per overlapping scope per project.

- atomic acquire under a directory mutex
- lock stores job, agent, scope, child PID
- stale lock reaped when the owner PID is gone or the lock is older than 24 h
- restart recovery terminates orphaned agent processes and releases locks

## Jobs

Agent job lifecycle (canonical): `queued -> running -> collecting -> completed`,
with terminal `failed`, `timed_out`, `cancelled`, `interrupted`. Delivery is a
separate dimension (`result.state`: `available -> acknowledged`); the composed
value is exposed as `lifecycle`.

Each job stores: job id, project, agent, task, role, scope, approval id,
prompt hash (not the prompt), runner pid, timestamps, exit code, artifact paths,
stdout/stderr counts and SHA-256, truncation, scope violation and delivery
metadata.

- artifacts: `state/artifacts/<project>/<jobId>/stdout.log` and `stderr.log`
  (separate streams) plus `manifest.json`, `runner.json`, `heartbeat`,
  `exit.json`; written by a detached runner, not by the MCP server
- records: `state/jobs/<project>/<jobId>.json`
- results: `state/results/<project>/<jobId>.json`
- `workspace.get_artifact` refuses a job that is still active and refuses any
  artifact flagged as containing credential-shaped output; an unreadable artifact
  also fails closed
- `agent.cancel` kills the agent tree; the runner records the exit and the
  monitor finalizes `cancelled`, so cancellation is never reported as success
- a timeout is enforced inside the runner, which stays authoritative after an MCP
  restart
- an MCP restart adopts live jobs instead of killing them; see
  [AUTO_JOB_RELAY.md](AUTO_JOB_RELAY.md)

## Audit

Events: `agent.started`, `agent.finished`, `job.finalized`, `job.interrupted`,
`job.reconciled`, `job.adopted`, `job.interrupt_deferred`, `agent.timed_out`,
`agent.cancel_requested`, `agent.lock_acquired`, `agent.lock_conflict`,
`agent.scope_violation`, `agent.recovered_orphan`, `agent.start_failed`.

Records include project, agent, role, scope, cwd, approval id, job id, exit code,
duration, artifact hash/path. Prompts are stored only as a hash.

## Multi-project reuse

See [PROJECT_PROFILES.md](PROJECT_PROFILES.md). The control plane is project
agnostic; EIMS is the first enabled profile. Every path, job, artifact, lock,
approval and audit entry is project-scoped.

## Commands

```powershell
node scripts/test-orchestration.mjs      # 22 synthetic security/orchestration checks
node scripts/test-control-plane.mjs      # 40 existing control-plane checks
```

## Onboarding a new project

1. Copy `gateway/projects/_template.json` to `<project-id>.json`.
2. Set the canonical workspace root and the exact deny/allow globs.
3. Choose allowed agents, roles, commands and test roots.
4. Keep `enabled: false` until the owner approves.
5. Enable, then run a read-only synthetic task and verify isolation.
6. Only then allow writer mode, with a declared scope.

Do not register arbitrary directories. Do not share approvals, locks, jobs or
artifacts across projects.
