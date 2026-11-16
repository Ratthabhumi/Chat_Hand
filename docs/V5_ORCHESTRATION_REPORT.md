# V5 — DWB Agent Orchestration + EIMS Incident Core v1

Date: 2026-11-16 (Asia/Bangkok)

## A. DWB

### Capability

| Capability | Status | Evidence |
|---|---|---|
| Agent registry with executable/version verification | **PASS** | `gateway/agents.json`, `gateway/lib/agents.mjs`, `agent.list` |
| `agent.run` with local single-use approval | **PASS** | `control-plane.mjs` agent.run; tests `agent.approved_read_only_run`, replay/mismatch |
| Complete prompt visible to approver | **PASS** | approval `preview` (24k cap), sanitized output in `approve.mjs`; test `approval.preview_shows_prompt` |
| Role enforcement (read_only/writer) | **PASS** | scope required for writer; read-only writes fail; tests |
| Single-writer locks | **PASS** | `gateway/lib/locks.mjs`; conflict test; release after reap |
| Persistent jobs + artifacts + exit code | **PASS** | `jobs/<project>/<job>.json`, `artifacts/<project>/<job>.log` |
| Cancellation / timeout / orphan recovery | **PASS** | `agent.cancel`, kill tree, 15 s guard, startup recovery; tests |
| Sensitive-output handling | **PASS** | synchronous artifact writes, scan every final status, running/flagged artifacts refused |
| Scope detection incl. `.git` and build dirs | **PASS** | `scope.mjs`; `.git/config` test; snapshot throws on read errors |
| Cross-project isolation | **PASS** | profiles alpha/beta/gamma; read/artifact/approval tests |
| Audit | **PASS** | agent start/finish/lock/scope/cancel/snapshot/sensitive events |

### Real agents

| Agent | Result |
|---|---|
| Claude Code 2.1.323 | **PASS (read_only)** — 69 s, exit 0, `OK`, no workspace change |
| Claude Code via ChatGPT + tunnel | **PASS** — plugin refreshed to 14 tools, approval `219d7615…`, job `6f23e868…`, 55.1 s, exit 0, artifact `OK`, no scope violation |
| OpenCode 2.3.0 | **PASS (read_only)** — 16 s, exit 0, `OK`, no workspace change |
| Codex | **BLOCKED** — no CLI on PATH; app is not a verified headless CLI |

Writer mode is implemented and covered by the synthetic harness; no real writer agent is claimed.

### Tests

- `node scripts/test-orchestration.mjs` — **22/22 PASS** (`evidence/v5-orchestration-acceptance.json`)
- `node scripts/test-control-plane.mjs` — **40 PASS / 0 FAIL / 1 NOT TESTED**
- `powershell -File scripts/Test-Repository.ps1` — exit 0

## B. Multi-project

- `gateway/projects/eims.json` enabled; `_template.json` disabled.
- Every workspace/agent tool accepts `project`; approvals, locks, jobs, artifacts and audit are project-scoped.
- `agent.cancel` cannot cross projects; `get_artifact` refuses other projects.
- Onboarding: `docs/PROJECT_PROFILES.md`, architecture: `docs/AGENT_ORCHESTRATION.md`.

## C. EIMS Incident Core v1

- Tables: `incidents`, `incident_evidence`; additive migration `b8d3f5c1a720` (parent `a4b7c9d2e601`), single head.
- Incident fields: status/severity/confidence/asset FK/first-last seen/unique dedupe key/root-cause state/owner/JSON summary.
- Evidence: unique `(source_type, source_id)`, digest, observed_at, added_by; no payload copies.
- Correlation: deterministic strong/medium/weak/none, 900 s window, reasons persisted; never asserts causality.
- Closed/resolved incidents are excluded from candidates; recurrence uses a per-bucket key; terminal incidents reject new evidence.
- Lifecycle: open → triage → investigating → resolved → closed, controlled reopen; close requires Knowledge Reviewer.
- API: `/api/v1/incidents` list/get/create/evidence/status; authenticated Engineer, reviewer-gated close.
- Audit: `INCIDENT_CREATED`, `INCIDENT_EVIDENCE_ADDED`, `INCIDENT_STATUS_CHANGED` in existing `audit_logs`.

### Tests (independent rerun)

| Suite | Result |
|---|---|
| Incident suite (fresh disposable container, non-superuser `f/f/f`) | **61 passed, 0 failed, 0 skipped**, exit 0 |
| Regressions (timeline/analyzer) | **261 passed, 0 failed, 1 skipped**, exit 0 |
| Migration | empty + populated upgrade, single head, non-superuser |

## D. Independent review

Claude Code (read-only) reviewed four rounds. Findings fixed:
1. Approver could not see the prompt → complete preview.
2. Sensitive output served / unscanned → synchronous writes, scan all statuses, withhold artifacts.
3. Scope skipped `.git`/build dirs and failed open → full snapshot, throw on read errors, fail job.
4. Post-finalize appends escaped the scan → `_finalized` guard, stream destroy, fail-closed scan.

Final round: **NO HIGH-SEVERITY FINDINGS**. Two low edge cases are documented in `evidence/v5-review.json`.

## E. Remaining

- Plugin catalog refreshed to 14 tools; `agent.list` and an approved `agent.run` were executed from ChatGPT successfully.
- Real writer mode is not claimed for any agent.
- Browser Acceptance remains NOT RUN (unchanged EIMS gate).
- Low-severity recurrence retry edge remains.

## F. Git state

- Chat_HAND: no commit/push; new files untracked/modified as listed by `git status`.
- EIMS: `integration/eims-consolidated` / `85493b2131d3e353453072559a5dfc301d75dd06`; 57 modified preserved; 69 untracked; `git diff --check` exit 0.
- No Operational DB/Redis/MinIO access; disposable PostgreSQL only.
