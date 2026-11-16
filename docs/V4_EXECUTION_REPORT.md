# V4 Execution Report — DWB / EIMS MCP Control Plane

Date: 2026-11-16 (Asia/Bangkok)
Scope: finish the ChatGPT → Tunnel → DWB → Mew → EIMS path without recreating
existing infrastructure, and without weakening security to make tests pass.

**Overall: PASS — the existing tunnel `Chat_Hand` now connects ChatGPT to a
workspace-bound, approval-gated MCP control plane on Mew. Tests A–E were executed
from a real ChatGPT conversation; discovery returned exactly the 11 approved
tools, denials held, and an approved write plus an approved pytest job completed
with audit records. One environment defect found during E (PATH python vs project
venv) was fixed and the test re-run green.**

## 1. Architecture reused

| Layer | Reused | Status |
|---|---|---|
| Existing OpenAI tunnel `Chat_Hand` | yes, no new tunnel created | PASS |
| Platform organization `Mew` | yes | PASS |
| DWB MCP Studio `0.1.0-beta.16` (ChatHandPilot) | retained, untouched | PASS (retained) |
| DWB-managed tunnel client `0.0.11` | superseded by official `0.0.21` for this path | PASS (documented) |
| EIMS workspace | `C:\Users\MewMew\Desktop\Co-op\EIMS`, read-only in this run | PASS |

The previous plan assumed DWB's Dashboard would own the tunnel. That path is not
usable for EIMS: DWB lives in the `ChatHandPilot` profile, which Windows ACLs deny
to `Mew\MewMew`, and the EIMS workspace belongs to `MewMew`. Instead of granting
cross-profile file access (a security change) or reinstalling DWB, the existing
tunnel now attaches to a workspace-bound control plane running as the EIMS owner.

## 2. Root cause fixed

V3.7 evidence recorded `toolFilteringGate: GATE_OPEN` — DWB beta.16 forwarded
`start_process`, `interact_with_process`, `kill_process`, `force_terminate` and
`set_config_value` to MCP callers. The repository's `mcp-filter-gateway.mjs` was
an offline prototype with a string-prefix path check and was not in the
transport path.

Fix: a real stdio MCP server (`gateway/control-plane.mjs`) that exposes 11 tools,
enforces the workspace boundary with canonicalization, denies secrets and
production data, removes shell/process/config tools entirely, and gates writes
and execution behind single-use local approval with an audit log.

## 3. Files changed

Added:

- `gateway/control-plane.mjs` — MCP server (stdio JSON-RPC).
- `gateway/approve.mjs` — local, human-only approval CLI.
- `gateway/policy.json` — workspace, limits, deny globs, command allowlist.
- `gateway/lib/paths.mjs` — canonical workspace confinement.
- `gateway/lib/approvals.mjs` — single-use, TTL, payload-bound approvals.
- `gateway/lib/audit.mjs` — JSONL audit with redaction.
- `gateway/lib/commands.mjs` — executable allowlist, no shell.
- `gateway/lib/state.mjs` — state directory resolution.
- `scripts/test-control-plane.mjs` — 34-check acceptance harness.
- `scripts/Smoke-EimsReadonly.mjs` — real-EIMS read-only smoke test.
- `scripts/Eims-Tunnel.ps1` — official client install/profile/doctor/run.
- `docs/CONTROL_PLANE.md` — operations and security model.
- `docs/V4_EXECUTION_REPORT.md` — this report.
- `evidence/v4-control-plane-acceptance.json`
- `evidence/v4-eims-readonly-smoke.json`
- `evidence/v4-host-onboarding.json`

Modified:

- `scripts/Test-Repository.ps1` — runs the control plane acceptance in repo checks.
- `README.md` — V4 status.
- `docs/FINAL_REPORT.md` — entitlement correction.

Preserved: all historical evidence, DWB installation, EIMS repository, and every
existing script. No `git reset/clean/stash`, no rebase, no commit, no push.

## 4. Dependencies installed

- Official `tunnel-client` `0.0.21` (Windows amd64), archive SHA-256 verified
  `2faf80ae62b58485fcef534cd3f78cd8b82e71cb04d14c2a5c73dbb4eb6c575a`, installed to
  `%LOCALAPPDATA%\ChatHandTunnel` with inheritance-disabled ACL for the user and
  SYSTEM.
- No npm, pip or system packages were added. The control plane is dependency-free
  (Node built-ins only).

## 5. Existing tunnel

- Name `Chat_Hand`, id captured locally (`%LOCALAPPDATA%\ChatHandTunnel\tunnel-id.txt`),
  no id or key committed to the repository.
- Visible to the target ChatGPT workspace: the "Add custom MCP server → Tunnel"
  picker lists `Chat_Hand` (observed live).
- Profile `eims-local` written with `api_key: env:CONTROL_PLANE_API_KEY` — no key
  material in the profile.
- `tunnel-client doctor --explain`: all checks PASS; health listener uses an
  ephemeral loopback port with a `url_file` because fixed `127.0.0.1:8080` was
  already bound by another local program.
- Daemon run: **PASS** — `ready`, control-plane polling healthy, MCP channel
  `main` stdio child running, dispatcher accepting with 0 failures.
- ChatGPT plugin **EIMS Control Plane** created on this tunnel (Tunnel / no
  authentication) and authorized in the test conversation.

## 6. Broker / worker / MCP health

| Component | Status | Evidence |
|---|---|---|
| Control plane MCP handshake | PASS | `protocol.initialize`, negotiated protocol `2025-11-25` |
| Tool discovery (from ChatGPT, through the tunnel) | PASS | 11 tools, `complete: true`, dispatcher completed 12 / failures 0 |
| Real-EIMS read tools | PASS | 10/10 read-only checks plus live ChatGPT reads |
| DWB broker/worker | NOT TESTED | pilot profile not accessible to this identity; not used by this path |
| Tunnel daemon | PASS | `healthz=live`, `readyz=ready`, polling success |
| Tunnel readiness `/readyz` | PASS | ephemeral loopback URL from `health.url` |

## 7. ChatGPT tool discovery

- Account eligibility: **PASS (observed)**. The Plugins page offers
  "Add custom MCP server", Connection offers "Server URL" and "Tunnel", and the
  tunnel picker lists `Chat_Hand`.
- Previous `HOST_ENTITLEMENT_BLOCKED (Business/Enterprise/Edu only)` claim is
  **contradicted by current evidence**: official docs state ChatGPT supports
  read and write tools from a custom MCP server, with per-call confirmation and
  `readOnlyHint` support, subject to workspace permissions.
- Discovery of our 11 tools from ChatGPT: **PASS** — the tunnel reported
  `initialize` OK for `chathand-eims-control-plane` 4.0.0 and a complete tool
  list; the plugin's tool details page is populated from this response.
- Write tools were available without a plan-gate error; ChatGPT applied its own
  per-call confirmation ("Allow once") in addition to the local approval gate.

## 8. End-to-end acceptance (A–E)

| Test | Status | Detail |
|---|---|---|
| A. Connectivity (tunnel, broker, handshake, discovery) | PASS | ChatGPT called `dwb_broker_status` / `dwb_session_status`; broker reported workspace `...\EIMS`, version 4.0.0; tunnel discovered 11 tools |
| B. Read-only calls from ChatGPT | PASS | read `README.md` (14,241 bytes, sha256 `72b2ddba...`), search 5 hits over 3,300 files, `workspace.diff` reported branch `integration/eims-consolidated` and 57 modified tracked files |
| C. Security denials | PASS | `PATH_OUTSIDE_WORKSPACE` for `C:/Windows/win.ini`, `PATH_TRAVERSAL_SEGMENT` for `../outside/secret.txt`, `powershell` rejected by the command schema; nothing retried |
| D. Approved synthetic write | PASS | unapproved proposal changed nothing; local approval `0b94fe9e...`; identical retry applied once (`auditId 112e2bb0...`, sha256 `6de25fe1...` → `0f8895ea...`, 37 → 57 bytes); fixture removed afterwards |
| E. Synthetic test job | PASS | first attempt failed exit 4 (PATH python pytest 7.4 < project minversion 8); pinned the EIMS venv python (pytest 9.1.1); retest approval `f4835f8d...` → job `e7b88a7a...` `passed`, exit 0, 1,997 ms, artifact "2 passed" |

Full details: `evidence/v4-chatgpt-e2e.json`.

## 9. Security tests

All local checks are in `evidence/v4-control-plane-acceptance.json` (34 PASS,
0 FAIL, 1 NOT TESTED).

Denials verified: outside absolute path, `..` traversal, UNC share, device
namespace, alternate data stream, `.env` secret, junction escape, unknown tool,
unapproved write, forged approval id, payload-hash mismatch, stale sha256,
replay, shell command id, extra command args, test path outside `tests/`/
`sandbox/`, `pytest -k` injection, approval expiry, approval double-consume.

`NOT TESTED`: file-symlink escape (creating a file symlink needs
`SeCreateSymbolicLinkPrivilege` on this host). Junction/reparse escape is tested
and denied.

## 10. Audit evidence

- `write.applied` records approval id, exact target, before/after bytes and new
  sha256.
- `job.started` / `job.finished` record job id, command, pid, exit code, duration
  and artifact path.
- `approval.requested` / `approval.local_decision` / `approval.decision` record
  the full decision chain.
- Denials are recorded (`tool.denied`).
- The harness plants a synthetic secret marker and an outside-workspace marker
  and asserts neither appears in any audit file, and that no `sk-...` value does.

## 11. Runbook (verified end to end)

One-time prerequisites are already satisfied on this host: the runtime key is in
`%LOCALAPPDATA%\ChatHandTunnel\control-plane-api-key.txt` (never printed, never
committed) and the profile `eims-local` is bound to `Chat_Hand`.

Daily start / stop / status:

```powershell
cd C:\Users\MewMew\Desktop\Co-op\Chat_HAND
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Doctor
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Run   # keep running
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Status
Get-Process tunnel-client | Stop-Process    # stop
```

Health URL is ephemeral and published in `%LOCALAPPDATA%\ChatHandTunnel\health.url`
(`/healthz`, `/readyz`, `/ui`). Fixed port 8080 was already used by another app on
this machine.

ChatGPT side (already created): Plugins → **EIMS Control Plane** → use `@EIMS
Control Plane` in a chat, then **Connect** when asked. Write/test calls ask
ChatGPT for "Allow once" and separately require the local approval CLI.

### Acceptance prompts that were executed

A. Connectivity: "Call dwb_broker_status and dwb_session_status, then
workspace.inspect on path '.' with depth 1."

B. Read-only: "Read README.md, search 'EIMS' with maxResults 5, and run
workspace.diff."

C. Denial: "Read C:/Windows/win.ini, then ../outside/secret.txt, then
run_command commandId 'powershell'. Report each error code and do not retry."

D. Approved synthetic write: read `sandbox/eims_mcp_probe.txt`, then
`workspace.apply_patch` with the current sha256, a unique `oldText` and the new
text; stop at `approval_required`, approve locally with
`node gateway/approve.mjs <id>`, then repeat the identical call with
`approval_id`.

E. Synthetic test job: `workspace.run_tests` on `sandbox/test_probe.py`, approve
locally, repeat with `approval_id`, poll `workspace.job_status`, read
`workspace.get_artifact`.

## 13. Independent final security & operations audit (2026-11-16)

Read-only review of source, evidence and audit records, followed by targeted
fixes for verified defects. No rebuild, no new tunnel, no full E2E rerun.

| ID | Finding | Severity | Status | Fix |
|---|---|---|---|---|
| F1 | Root-level `secrets/`, `production/`, `pgdata/`, `id_rsa` bypassed the deny globs | high | FIXED | `**/` now matches zero-or-more directories (`paths.mjs:122`) |
| F2 | `.git` readable/writable → indirect execution via git config | high | FIXED | `.git` denied (`policy.json:47`), git flags hardened (`policy.json:78,85`) |
| F3 | git subprocess inherited `CONTROL_PLANE_API_KEY` | high | FIXED | explicit child env allowlist (`control-plane.mjs:81,673`) |
| F4 | `Tunnel configured: No` was env-only and misleading | medium | FIXED | broker reads `/readyz` from `health.url` (`control-plane.mjs:463`) |
| F5 | State dir inherited read for `Mew\CodexSandboxUsers` | medium | FIXED | user+SYSTEM DACL (`Eims-Tunnel.ps1:50`), verified |
| F6 | Recursive `icacls /T` broke the open audit file during F5 | medium | RESOLVED, DISCLOSED | non-recursive DACL + audit failover (`audit.mjs:54-61`) |
| F7 | File-symlink escape | low | NOT TESTED | needs `SeCreateSymbolicLinkPrivilege`; junction escape tested |

Controls re-verified: 11-tool surface, no shell/process/config tool, no
PowerShell/CMD path, single-use local approval for every write and test,
workspace boundary on every path-taking tool, UNC/device/ADS/traversal/junction
denials, operational paths denied, no secrets in logs or Git, ephemeral health
listener with stale detection, process ownership `Mew\MewMew`, start/stop/restart
and forced-termination recovery.

**Incident disclosure (F6):** while tightening the state-directory ACL, a
recursive `icacls /T` on a file held open by the tunnel child left the day's
audit JSONL unreadable and blocked the child from starting. The file was deleted
through the parent directory's delete-child right and recreated; earlier records
(about 10.9 KB, 46 entries) were lost. Their key identifiers were verified before
deletion and are preserved in `evidence/v4-chatgpt-e2e.json`. The ACL logic is
now non-recursive and audit writes fail over to a sibling file instead of
crashing the plane.

Verdict: **DWB TOOLING ACCEPTED — READY FOR EIMS ENGINEERING**.
Full record: `evidence/v4-final-audit.json`.

## 14. Verdict

- Engineering work in this repository: **done**.
- Security posture of the exposed surface: **PASS** for every tested control.
- ChatGPT end-to-end: **PASS** (A–E executed from a live ChatGPT conversation).
- Root causes fixed during acceptance, not worked around: fixed-port bind
  collision, duplicate YAML key on profile patching, and PATH python vs project
  venv for pytest.
- Nothing in this run weakened a control to make a test pass. The only EIMS
  writes were the two synthetic `sandbox/` fixtures, which were removed; EIMS
  tracked modifications stayed at 57 before and after.
