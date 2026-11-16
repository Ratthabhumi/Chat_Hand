# V6 — EIMS Auto Job Relay

Date: 2026-11-16 (Asia/Bangkok)
Design: [AUTO_JOB_RELAY.md](AUTO_JOB_RELAY.md)

## A. What changed

Before V6 an agent job was a child of the MCP server and nothing observed it: the
caller had to poll `workspace.job_status`, fetch the artifact by hand, and an MCP
restart killed a healthy agent.

V6 adds a durable relay behind the existing approval-gated `agent.run`:

| Capability | Implementation | Status |
|---|---|---|
| Detached execution | `gateway/lib/agent-runner.mjs` spawns the agent with stdout/stderr on file descriptors | **PASS** |
| Durable job store | `gateway/lib/job-store.mjs`, atomic writes, separate result envelopes | **PASS** |
| Background monitor | `gateway/lib/job-monitor.mjs`, 1 s bounded scan, restart adoption | **PASS** |
| Bounded wait | `jobs.wait`, default 30 s, hard max 40 s, optional | **PASS** |
| Result retrieval | `jobs.get_result`, chunked, SHA-256 verified | **PASS** |
| Delivery ledger | collected / retrieved / acknowledged are distinct | **PASS** |
| Job listing | `jobs.list`, session-scoped by default | **PASS** |
| Explicit acknowledgement | `jobs.ack_result`, idempotent | **PASS** |
| Artifact integrity | split streams, per-stream SHA-256, truncation flag | **PASS** |
| Secret withholding | broader detector, incl. the interruption path | **PASS** |

Unchanged: local single-use approval for every launch, role enforcement, writer
locks, project isolation, audit, no shell, no new listener, prompt stored only as
a hash.

## B. Tests

| Suite | Result | Evidence |
|---|---|---|
| `node scripts/test-job-relay.mjs` | **25 passed, 0 failed** | `evidence/v6-job-relay-acceptance.json` |
| `node scripts/test-orchestration.mjs` | **22 passed, 0 failed** | `evidence/v5-orchestration-acceptance.json` |
| `node scripts/test-control-plane.mjs` | **40 passed, 0 failed, 1 not tested** | `evidence/v4-control-plane-acceptance.json` |
| `node scripts/Smoke-EimsAgentRelay.mjs` | **7 passed, 0 failed** (agent `claude_code`) | `evidence/v6-real-relay-e2e.json`, archived runs in `evidence/v6-real-relay-runs/` |

The relay suite covers: bounded wait, `still_running` timing, split streams,
chunk hashes, retrieval ledger, acknowledgement idempotency, session denial,
cross-session approval, agent crash, sensitive withholding (both directions),
the full detector matrix and its false-positive boundary, MCP-restart survival,
duplicate completion, runner crash, missing exit metadata, forged exit rejection,
late-exit reconciliation, raw-token absence on disk, and the broker report.

## C. Real read-only end-to-end

`scripts/Smoke-EimsAgentRelay.mjs` ran a real **approved read-only** job through
the relay against the real EIMS workspace. Two runs are archived:

| Run | Agent | Outcome |
|---|---|---|
| `07-13-46Z` | Claude Code 2.1.323 | **PASS 7/7** — `jobs.wait` returned `still_running` after 40 s (bounded, as designed), `jobs.get_result` then retrieved the completed job: exit 0, 231 bytes, `sha256 1cdff417…`, correct branch/modified-count answer, acknowledged |
| `07-11-34Z` | OpenCode 2.3.0 | relay behaviour **PASS**, agent **failed** — the provider refused the request ("requires more credits"); exit 1, stderr captured and retrievable, job correctly recorded `failed` |

The second run is kept deliberately: it demonstrates that an agent failure is
captured and delivered, not hidden behind a green relay result.

EIMS worktree unchanged in both runs: `integration/eims-consolidated`,
`85493b2131d3e353453072559a5dfc301d75dd06`, 126 entries (57 modified,
69 untracked).

## D. Independent review

Claude Code, read-only, three rounds (`evidence/v6-review.json`):

1. Round 1: one HIGH (interrupt could release a writer lock without proving the
   process dead) plus five medium/low findings.
2. Round 2: the fix introduced a new HIGH (unbounded pid kills on the reconcile
   loop). Also confirmed the token, session, pattern, interrupt-scan and token
   leak fixes.
3. Round 3: **NO HIGH-SEVERITY FINDINGS**. Residuals were addressed
   (cache TTL, probe timeout, Stripe test, reconcile test, doc corrections).

## E. Delivery to ChatGPT — the honest boundary

An external gateway cannot inject an unsolicited assistant message into an
existing ChatGPT conversation. V6 therefore delivers **on demand**:

1. `jobs.wait` inside the tool call (≤ 40 s) — no user action, no polling.
2. `jobs.get_result` later — chunked and hashed.
3. A ChatGPT scheduled task *inside the chat* can call those tools and report
   back in the same conversation. That is a supported host mechanism, but its
   cadence has **not** been verified on this account and is not assumed.
4. A Windows toast is **not implemented** and must never be described as ChatGPT
   delivery.

## F. Not claimed

- ChatGPT scheduled-follow-up cadence or delivery (owner account action).
- Survival of a Windows restart (jobs become `interrupted`).
- Real writer-mode acceptance through the relay.
- Browser Acceptance for any EIMS feature.
- A dashboard UI.

## G. Git state

- Chat_HAND: no commit/push; new and modified files are uncommitted.
- EIMS: no application change from this work.
- No operational database, Redis, MinIO or credential access.

## H. Finalization (2026-11-16)

- **Local surface PASS** — 18 tools verified by name and callability
  (`evidence/v6-mcp-surface.json`). The ChatGPT host catalog still needs a
  user-side refresh; that is not claimed.
- **The single `NOT TESTED` control-plane case** is `deny.symlink_file_escape`:
  the host lacks `SeCreateSymbolicLinkPrivilege` (reproduced by a direct probe).
  It is an environment limitation, not an uncovered branch: the same
  reparse-point deny path is proved by `deny.junction_escape`.
- **New residual finding** — a hard link inside the workspace to a file outside
  it is readable. Documented; the guard was not changed. See
  [AUTO_JOB_RELAY.md §13](AUTO_JOB_RELAY.md).
- **Writer smoke is BLOCKED**, not failed: OpenCode cannot run (provider
  credits), and the substitute Claude Code writer job was never approved locally
  — the approval stayed `pending`, so nothing executed. That is the gate working
  as designed.
- Everything else in [§B](#b-tests) and [§C](#c-real-read-only-end-to-end) was
  re-run against the current code on 2026-11-16.
