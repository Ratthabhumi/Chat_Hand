# Chat_Hand: Final Quota Fallback MVP — GitHub + Windows Remote + Source-Guided Skills

## V6 status — 2026-11-16 (current)

**EIMS Auto Job Relay: jobs now run detached, are monitored automatically, and their evidence is retrievable without manual polling.**

- **`AUTO_JOB_RELAY`**: **`PASS (local)`** — a detached runner owns the agent, so an MCP restart cannot kill a healthy job; a background monitor finalizes from runner exit metadata; results are retrieved through `jobs.wait` / `jobs.get_result` with per-stream SHA-256; `jobs.ack_result` records acknowledgement separately from retrieval.
- **`RELAY_TESTS`**: **`25/25 PASS`** (`node scripts/test-job-relay.mjs`, `evidence/v6-job-relay-acceptance.json`); orchestration **22/22**, control plane **40 pass / 1 not tested**.
- **`REAL_AGENT`**: **`PASS`** — an approved read-only Claude Code job through the relay: `jobs.wait` returned `still_running` at the 40 s bound, `jobs.get_result` retrieved the completed result (exit 0, `sha256 1cdff417…`), acknowledged, EIMS worktree unchanged. An OpenCode run is archived too and shows the relay correctly capturing a provider-credit failure (`evidence/v6-real-relay-runs/`).
- **`INDEPENDENT_REVIEW`**: **`NO HIGH-SEVERITY FINDINGS`** after three read-only rounds; one HIGH in round 1 and one new HIGH in round 2 were both fixed (`evidence/v6-review.json`).
- **`CHATGPT_PUSH`**: **`NOT SUPPORTED`** — an external gateway cannot inject an unsolicited message into a conversation. Delivery is on demand; a scheduled task *inside the chat* is a supported follow-up but its cadence is **not verified** on this account.
- **`TOOL_SURFACE`**: **18 tools** (14 + `jobs.list`, `jobs.wait`, `jobs.get_result`, `jobs.ack_result`). Plugin catalog refresh in ChatGPT is still required to see them.

Read [Auto Job Relay design](docs/AUTO_JOB_RELAY.md) · [V6 report](docs/V6_AUTO_JOB_RELAY_REPORT.md) · [Control plane operations](docs/CONTROL_PLANE.md) · [Agent orchestration](docs/AGENT_ORCHESTRATION.md)

```powershell
node scripts/test-job-relay.mjs
node scripts/test-orchestration.mjs
node scripts/test-control-plane.mjs
node scripts/Smoke-EimsAgentRelay.mjs
```

## V4 status — 2026-11-16

**ChatGPT → existing tunnel `Chat_Hand` → workspace-bound EIMS control plane is live and accepted end to end.**

- **`CONTROL_PLANE`**: **`PASS`** — `gateway/control-plane.mjs` exposes exactly 11 tools (8 read-only, 3 approval-gated), confines every path to the canonical EIMS root (traversal, UNC, device namespace, ADS and junction escapes denied), denies secret/production files, removes all shell/process/config tools, and requires a single-use local approval for writes and test execution. 34/34 local checks pass, 1 not tested (file symlink needs a Windows privilege).
- **`EIMS_READONLY`**: **`PASS`** — 10/10 checks against the real EIMS workspace; EIMS git head/status hash unchanged.
- **`TUNNEL_CLIENT`**: **`PASS`** — official `tunnel-client` 0.0.21 (SHA-256 verified), hardened ACL, `eims-local` profile on the existing `Chat_Hand` tunnel, ephemeral health listener, `doctor` PASS, daemon `ready`.
- **`CHATGPT_ELIGIBILITY`**: **`PASS`** — custom MCP server with Tunnel was created and used; the earlier "Business/Enterprise only" claim is refuted by live evidence.
- **`CHATGPT_E2E`**: **`PASS`** — from a real ChatGPT chat: 11-tool discovery, read `README.md`, search, git diff, three denials (`PATH_OUTSIDE_WORKSPACE`, `PATH_TRAVERSAL_SEGMENT`, shell command rejected), one locally approved patch applied once, and one locally approved pytest job (`2 passed`, exit 0) with job id + artifact + audit.
- **`FINAL_AUDIT`**: **`ACCEPTED`** — independent security/operations review fixed four verified gaps (root-level deny-glob bypass, `.git` indirect execution, secret inheritance by git, state-dir ACL) and corrected tunnel health reporting. One file-symlink case is NOT TESTED (Windows privilege). No high/critical finding remains: **DWB TOOLING ACCEPTED — READY FOR EIMS ENGINEERING**.
- **`AGENT_ORCHESTRATION`**: **`PASS (read_only)`** — `agent.list` / `agent.run` / `agent.cancel` added with registry verification, local single-use approval, role enforcement, single-writer locks, persistent jobs, cancellation, timeout, restart recovery and audit. 19/19 synthetic checks pass. Real Claude Code and OpenCode read-only jobs succeeded; Codex is BLOCKED (no CLI).
- **`MULTI_PROJECT`**: **`PASS`** — project profiles with per-project workspace, deny/allow policy, agents, roles, jobs, artifacts, locks and approvals. EIMS is the only enabled profile; the template is disabled.

Read [Control plane operations](docs/CONTROL_PLANE.md) · [Agent orchestration](docs/AGENT_ORCHESTRATION.md) · [Project profiles](docs/PROJECT_PROFILES.md) · [V4 execution report](docs/V4_EXECUTION_REPORT.md) · [Final audit evidence](evidence/v4-final-audit.json).

```powershell
node scripts/test-control-plane.mjs
node scripts/Smoke-EimsReadonly.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Eims-Tunnel.ps1 -Action Setup
```

### Historical status (V3.7, 2026-11-02) — superseded by V4 above
- **`QUOTA_FALLBACK_MVP`**: **`READY_FOR_OWNER_ACCEPTANCE`** — ChatGPT uses connected GitHub and Remote Desktop Commander to research, analyze, edit, and test workflows without Codex dependence.
- **`CHATGPT_GITHUB`**: **`VERIFIED`** — Directly operational for repository inspection, code review, commits, and PR actions.
- **`CHATGPT_WINDOWS_REMOTE`**: **`VERIFIED`** — Remote Desktop Commander v0.3.1 ONLINE. Recommended owner action: change ChatGPT plugin permissions to "Allow read actions" or "Always ask".
- **`CHATGPT_SKILLS`**: **`SOURCE_GUIDED`** — Pinned, reviewed Skills available via GitHub source without requiring DWB runtime invocation.
- **`DWB_LOCAL`**: **`VERIFIED`** — Installed and doctor-validated under `ChatHandPilot`. Main-account DWB confirmed **ABSENT** (no reinstallation required).
- **`DWB_HOSTED`**: **`BLOCKED / OPTIONAL`** — Full Custom MCP write/action tools restricted by OpenAI to Business/Enterprise/Edu. Cloud Tunnel remains **OFF**. *(Superseded by V4: this account does offer custom MCP + Tunnel; see `CHATGPT_ELIGIBILITY` above.)*
- **`CHATGPT_HOST_E2E`**: **`PENDING_OWNER_SMOKE_TEST`** — Single reversible smoke test ready for owner execution from ordinary ChatGPT Chat.
- **`PR_STATUS`**: **`READY_FOR_OWNER_MERGE_REVIEW`** — PR #2 ready for final merge review.

See [Thai Operations & Unified Quick Start Guide](docs/RESTRICTED_PILOT_V32.th.md).

---

V3.7: **EXECUTION-ONLY IMPLEMENTATION / DUAL-LANE ARCHITECTURE ACTIVE**. Lane A (ChatGPT + GitHub Plugin) active for research, review, and repository actions. Lane B (ChatHandPilot + DWB MCP Studio) active for local sandbox testing. Cloud Tunnel kept OFF (hosted entitlement blocked for full write/action tools on Plus/Pro; broker tool filtering gate open). Implemented focused pilot acceptance harness ([scripts/Invoke-PilotAcceptance.ps1](scripts/Invoke-PilotAcceptance.ps1), [scripts/Test-PilotAcceptance.mjs](scripts/Test-PilotAcceptance.mjs)) and tested default-deny MCP Tool Filter Gateway ([gateway/mcp-filter-gateway.mjs](gateway/mcp-filter-gateway.mjs)). See [Thai operations and pilot test guide](docs/RESTRICTED_PILOT_V32.th.md).

V3.6: **LOCAL INSTALLATION PASS / RUNTIME AND HOSTED ACCEPTANCE PENDING**. ChatHandPilot vendor installation passed under corrected Node lock parser (exit code 0, 208 release files matched, managed worker 0.2.50 validated, managed tunnel 0.0.11 validated, 7 agent skills policies validated, doctor/exact workspace/workerCap PASS). Preserved evidence in [evidence/v3.6-pilot-installation-result.json](evidence/v3.6-pilot-installation-result.json). Hosted entitlement check: **HOST_ENTITLEMENT_BLOCKED** for full MCP write/action capabilities on Plus/Pro (OpenAI limits Custom MCP full write tools to Business/Enterprise/Edu). Cloud stays OFF. See [Thai operations guide](docs/RESTRICTED_PILOT_V32.th.md). Earlier statuses below are historical.

V3.5: **BLOCKED pending corrected Pilot continuation**. Fixed a reproduced Windows PowerShell npm empty-key parser defect without weakening pins; individual staging checkpoints precede one-attempt recovery. See [current command](docs/RESTRICTED_PILOT_V32.th.md). Cloud OFF; previous statuses below are historical.

V3.4: **BLOCKED pending Pilot recovery execution**. Actual synthetic protected-file denial passed; prepared a guarded single-attempt staging recovery. Historical root cause UNKNOWN, cloud OFF. See [current recovery packet](docs/RESTRICTED_PILOT_V32.th.md). Earlier statuses are historical.

V3.3: **BLOCKED / root cause UNKNOWN**. Owner diagnostic confirms external phase without config/result. No installer retry or cloud start. See [current owner handoff](docs/RESTRICTED_PILOT_V32.th.md). Earlier statuses below are historical.

# Chat_Hand

Latest V3.2 owner execution: **BLOCKED at setup-dwb**, not installed/accepted. Pilot identity, non-admin token, payload integrity and local file I/O passed; protected-fixture denial is inconclusive. Cloud remains off. See [current diagnostic handoff](docs/RESTRICTED_PILOT_V32.th.md) and [returned result](evidence/v3.2-pilot-execution.json). Do not rerun installation until the private error is classified.

**V3.2:** existing pilot account confirmed Standard User with a registered/loaded profile. Current Codex is still the original identity; target-user runtime/ACL/E2E are not verified. A narrow-ACL neutral transfer bundle is ready. [One owner command in Thai](docs/RESTRICTED_PILOT_V32.th.md). Do not create another account/key or start cloud access yet.

Windows local AI integration audit and a reproducible, synthetic file probe.

**V3 status: PARTIAL (2026-10-29, Asia/Bangkok).** Owner selected DWB MCP Studio + its managed OpenAI Tunnel. Installed isolated beta.16 with one worker and an explicit sandbox allowlist. Local MCP reads and outside/traversal/junction denial passed. Shell confinement FAILED and dependency advisories remain, so the cloud tunnel is stopped and ChatGPT E2E is unverified. V1/V2 evidence is preserved.

Start with [FINAL_REPORT.md](docs/FINAL_REPORT.md), [INSTALLATION.md](docs/INSTALLATION.md) and [OPERATIONS.md](docs/OPERATIONS.md). Unresolved source/security questions are in [RESEARCH_HANDOFF.md](docs/RESEARCH_HANDOFF.md). The old [V2 report](docs/V2_REPORT.md) is historical; coding fallback work is paused by the V3 owner decision.

```powershell
powershell -NoProfile -File .\scripts\Get-Preflight.ps1
powershell -NoProfile -File .\scripts\Test-LocalSandbox.ps1
powershell -NoProfile -File .\scripts\Test-Repository.ps1
```

The probe uses normal local filesystem access. It does not implement MCP, OS isolation, or a directory access policy. Keep production projects and secrets outside the remote pilot. No dependency install or administrator access is required.

[Coding trial specification](benchmark/TASK.md): evaluate an independent model in a separate worktree. The starter intentionally fails; checker self-tests passing do not mean an AI trial passed. Windows CI checks only local artifacts.

[Comparison and scoring](docs/FALLBACK_COMPARISON.md) · [Status/start/stop/recovery](docs/OPERATIONS.md). OpenCode 1.19.5 was found locally; V2 has not been installed or verified.

```powershell
powershell -NoProfile -File .\scripts\Dwb-Pilot.ps1 -Action Status
powershell -NoProfile -File .\scripts\Dwb-Pilot.ps1 -Action Dashboard
```

Dashboard opens the local UI only. Do not connect the hosted tunnel until the shell/security review and owner account steps pass.

**Agent Skills are in V3:** five pinned/reviewed MANUAL/ASK packages installed; local MCP activation/denial checks passed. Two unreviewed extras found AUTO were retained and forced MANUAL. [Skills guide and exact owner Chat test](docs/AGENT_SKILLS.md). Real Chat-host activation remains pending; instruction delivery is not proof of model behavior or Tunnel E2E.

**V3.1 update:** seven reviewed instruction packages now installed (add MANUAL threat-model and frontend-design); original five pins preserved. [Coverage/backend catalog](docs/SKILLS_CATALOG.md), [dependency triage](docs/DEPENDENCY_TRIAGE.md), and [one owner account-preparation packet in Thai](docs/OWNER_ACCOUNT_SETUP.th.md). Owner already has Tunnel/key; do not create or share another key. Pilot profile/credential setup and OS/server gates remain unverified, so cloud stays stopped.
