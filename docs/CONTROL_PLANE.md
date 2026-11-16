# Chat_Hand MCP Control Plane (V4)

Workspace-bound, allowlisted, approval-gated MCP server for the EIMS project.
It is the MCP server that the existing OpenAI Secure MCP Tunnel (`Chat_Hand`)
attaches to.

## Why this exists (root cause)

DWB MCP Studio `0.1.0-beta.16` forwards Desktop Commander process and config
tools (`start_process`, `interact_with_process`, `kill_process`,
`force_terminate`, `set_config_value`) to any connected MCP client. The V3.7
acceptance run recorded this as `GATE_OPEN`, and a supported upstream tool
allowlist was not available in the inspected beta.16 broker.

The prototype `gateway/mcp-filter-gateway.mjs` cannot fix that: it is not in the
transport path, and its path check is a string prefix comparison.

This control plane replaces the exposure model:

- ChatGPT never talks to DWB/Desktop Commander directly.
- It sees exactly the tools below, nothing else.
- The process runs as the project owner, bound to one canonical workspace root.
- Writes/execution require an approval granted locally, out of band.

## Exposed tool surface

| Tool | Class | Approval | Notes |
|---|---|---|---|
| `dwb_broker_status` | read | no | plane readiness, workspace, tunnel id presence, no secrets |
| `dwb_session_status` | read | no | session id, binding, tool surface |
| `workspace.inspect` | read | no | bounded tree walk, skips `.git`, `node_modules`, `venv` |
| `workspace.read_file` | read | no | UTF-8 text, size cap, sha256, secret/binary denial |
| `workspace.search` | read | no | literal or bounded regex, max 100 hits |
| `workspace.diff` | read | no | `git status --porcelain` + `git diff --stat`, never mutates |
| `workspace.job_status` | read | no | job state, exit code, duration |
| `workspace.get_artifact` | read | no | captured stdout/stderr, size cap |
| `workspace.apply_patch` | write | **yes** | exact text replacement, sha256 precondition, unique match |
| `workspace.run_tests` | execute | **yes** | allowlisted pytest, only under `tests/` or `sandbox/` |
| `workspace.run_command` | execute | **yes** | only `git_status`, `git_diff_stat`; extra args rejected |
| `agent.list` | read | no | approved agent registry + live availability |
| `agent.run` | execute | **yes** | one approved agent, one task, role + scope enforced |
| `agent.cancel` | control | no | terminate job tree, release writer lock |
| `jobs.list` | read | no | session-scoped job list (metadata only) |
| `jobs.wait` | read | no | bounded wait for one job (default 30 s, max 40 s) |
| `jobs.get_result` | read | no | result envelope + chunked stdout/stderr with hashes |
| `jobs.ack_result` | delivery | no | explicit user acknowledgement; idempotent |

`jobs.*` implement the Auto Job Relay. They are read-only except
`jobs.ack_result`, which only changes delivery metadata. See
[AUTO_JOB_RELAY.md](AUTO_JOB_RELAY.md).

Every path-taking tool accepts `project` (default `eims`); see
[PROJECT_PROFILES.md](PROJECT_PROFILES.md). Agent behavior and limits are in
[AGENT_ORCHESTRATION.md](AGENT_ORCHESTRATION.md).

No process, shell, config-mutation, package-install, network or database tool is
exposed. Unknown tool names are rejected at the JSON-RPC layer (`-32601`) and
audited.

## Security model

**Workspace boundary** (`gateway/lib/paths.mjs`)

- One canonical root (`fs.realpathSync.native`), default
  `C:\Users\MewMew\Desktop\Co-op\EIMS`.
- Rejects `..` segments, UNC paths, device namespace (`\\?\`, `\\.\`),
  alternate data streams (`file.txt:stream`), NUL bytes.
- Canonicalizes the deepest existing ancestor and the final existing target, so
  junctions, symlinks and reparse points that resolve outside the root are
  denied.
- Residual risk: Windows path resolution is not atomic. A reparse point created
  between validation and `open()` is a TOCTOU window. The plane re-validates
  immediately before each write and never follows an uncanonicalized path.
  This is a policy boundary, not an OS sandbox.

**Secret and production denial** (`gateway/policy.json`)

- Denied: `.env*` (except `.env.example`/`.sample`/`.template`), `*.pem`, `*.key`,
  `*.pfx`, `*.p12`, `id_rsa*`, `id_ed25519*`, `secrets/`, `.aws/`, `.ssh/`,
  `*.dpapi`, `credentials*.json`, `pgdata/`, `minio-data/`, `production/`,
  `prod-data/`, and `.git/` at the root or nested.
- Glob semantics are explicit: a leading `**/` matches zero or more directories,
  so root-level protected directories are denied too.
- No database, Redis, MinIO, gateway or HTTP client exists in this process, so
  operational services cannot be reached even if asked. The only network call is
  a loopback `GET /readyz` against the local tunnel health listener.

**Command execution** (`gateway/lib/commands.mjs`)

- No shell (`shell: false`), no free-form command string; callers pick a
  command id.
- Executables resolved from `PATH`, restricted to `allowedExeRoots`.
- A command may pin an `exePath` (used here for the EIMS venv python so pytest
  satisfies the project's `minversion`); the pin is accepted only when it is a
  real file inside an allowed root, otherwise resolution falls back to `PATH`.
- Arguments come from policy or are validated against a strict pattern; shell
  metacharacters are rejected.
- git runs with `core.fsmonitor=false`, `core.pager=cat`,
  `protocol.allow=never`, `--no-ext-diff`, `--no-textconv`,
  `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`.
- Child processes (git and pytest) receive an explicit environment allowlist;
  the runtime key and other credentials are never inherited.
- Jobs are killed at the timeout, output is capped, and a job id is returned.

**Approval** (`gateway/lib/approvals.mjs`, `gateway/approve.mjs`)

1. The MCP caller requests a write/execution. Nothing changes.
2. The response contains `status: approval_required`, an `approvalId`, the exact
   target, the summary, a payload hash, and expiry (default 300 s).
3. A human runs `node gateway/approve.mjs <id> --approve` locally and types
   `APPROVE` (or uses the explicit flag in a trusted local script).
4. The caller repeats the **identical** call with `approval_id`.
5. Consumption is atomic (`open(..., 'wx')` lock file), single-use, bound to the
   exact payload hash, and expiry-checked.
6. Replay, payload edits, forged ids and expired ids are all denied.

ChatGPT saying "I approve" is not a gate; only step 3 is.

**Audit** (`gateway/lib/audit.mjs`)

- JSONL at `%LOCALAPPDATA%\ChatHandControlPlane\audit\audit-YYYY-MM-DD.jsonl`.
- Records: tool invocation, session id, request id, approval requested/decided/
  consumed, exact write target and new sha256, job start/finish with exit code
  and artifact, denials and error codes.
- Values matching key/token/secret/password patterns and `sk-...` shapes are
  redacted. The acceptance run asserts that a planted secret never reaches the
  log.
- If the primary file cannot be appended (damaged ACL or lock), the writer fails
  over to a sibling `-fallback-<ts>.jsonl`; if that also fails, the tool call
  errors instead of running unaudited.
- The state directory DACL is current-user + SYSTEM only (no inherited group
  read access); the tunnel install directory uses the same policy.

## Runbook

```powershell
# 1. Local acceptance (synthetic fixture; writes only to a temp workspace)
node scripts/test-control-plane.mjs

# 1b. Agent orchestration + Auto Job Relay (synthetic agents, disposable state)
node scripts/test-orchestration.mjs
node scripts/test-job-relay.mjs

# 2. Read-only proof against the real EIMS workspace (EIMS git state must not change)
node scripts/Smoke-EimsReadonly.mjs

# 2b. Real approved read-only agent through the relay (OpenCode, unchanged worktree)
node scripts/Smoke-EimsAgentRelay.mjs

# 3. Install the official tunnel client + profile (already done on this host)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Setup

# 4. Runtime key lives locally (never in chat, never committed)
#    %LOCALAPPDATA%\ChatHandTunnel\control-plane-api-key.txt
#    or $env:CONTROL_PLANE_API_KEY for one terminal only.

# 5. Validate and run
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Doctor
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Run
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Status
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Stop
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Restart
```

`Status` reports `stale: true` when a health file exists but `/readyz` is
unreachable, and `Run` deletes a stale file before starting. `Restart` stops,
starts hidden, waits for readiness, and returns the new health URL.
`dwb_broker_status` reports the same reality as a `tunnel` object
(`ready`, `stale`, `healthFilePresent`, `httpStatus`) instead of an env-only
flag.

The health listener uses an **ephemeral loopback port** and publishes the base URL
in `%LOCALAPPDATA%\ChatHandTunnel\health.url` (`/healthz`, `/readyz`, `/ui`).
A fixed `127.0.0.1:8080` is not used because another local app can hold it.

ChatGPT side: Plugins → **EIMS Control Plane** → in a chat use `@EIMS Control
Plane` → **Connect**. Write and execute calls also require ChatGPT's own
"Allow once" confirmation, then the local approval CLI. Both gates are required.

Stop DWB's own tunnel first if it is running, so one tunnel has one MCP server:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Dwb-Pilot.ps1 -Action Stop
```

## Approval walkthrough

```text
ChatGPT: workspace.apply_patch { summary, patches: [{path, expectedSha256, oldText, newText}] }
Plane:   status=approval_required, approvalId=<uuid>, localAction="node .../approve.mjs <uuid> --approve"
Human:   node gateway/approve.mjs <uuid>          (types APPROVE)
ChatGPT: same call + approval_id=<uuid>
Plane:   status=applied, auditId=..., applied=[{path, sha256}]
```

Replay returns `APPROVAL_NOT_APPROVED:consumed` or `PATCH_PRECONDITION_FAILED`.

## Known limits

- Policy boundary only; it does not replace a Windows sandbox, VM or restricted
  token.
- File symlink creation needs `SeCreateSymbolicLinkPrivilege` on this host, so
  the symlink-escape case is `NOT TESTED`; junction escape is tested and denied.
- A **hard link** created inside the workspace to a file outside it is readable
  through `workspace.read_file`. Hard links need no privilege on the same volume.
  Creating one requires local write access, and this is not a write or execution
  path; it is recorded as a residual risk rather than "fixed" with a rule that
  would reject legitimate files.
- The tunnel runtime key is an external account secret, stored only in
  `%LOCALAPPDATA%\ChatHandTunnel\control-plane-api-key.txt`.
- DWB beta.16's bundled tunnel client is `0.0.11`; the supported client is
  `0.0.21`. This plane uses the official `0.0.21` binary.

## Evidence

- `evidence/v4-control-plane-acceptance.json` — 34 checks, synthetic workspace.
- `evidence/v4-eims-readonly-smoke.json` — 10 checks, real EIMS, untouched.
- `evidence/v4-chatgpt-e2e.json` — A–E from a live ChatGPT conversation.
- `evidence/v4-host-onboarding.json` — tunnel/account/tunnel-client facts.
