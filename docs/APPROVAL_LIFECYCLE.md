# Approval Lifecycle — Reliability Fix

Date: 2026-11-17
Scope: `gateway/lib/approvals.mjs`, `gateway/approve.mjs`,
`gateway/control-plane.mjs` consume call sites, `gateway/policy.json`.

## 1. Incident evidence

Two real approvals were inspected from the authoritative state directory.

### Attempt 1 — genuine expiry before the MCP repeat

| Event | UTC |
|---|---|
| approval requested | 2026-11-17T18:55:08.996Z |
| local decision approved | 2026-11-17T18:55:54.542Z |
| MCP consume attempt | 2026-11-17T19:01:07.609Z |
| expiry | 2026-11-17T19:00:08.996Z |

The approval was approved 46 s after creation, but the identical MCP call
arrived 5 m 13 s after creation — 59 s after the five-minute expiry. The record
was correctly `pending`/approved-but-unconsumed and was marked `expired`. **This
part was latency, not a state bug.** The five-minute TTL was too short for the
observed human + caller round trip.

### Attempt 2 — consumed record reclassified as expired

| Event | UTC |
|---|---|
| approval requested | 2026-11-17T19:01:59.751Z |
| local decision approved | 2026-11-17T19:04:18.933Z |
| MCP consume (job started) | 2026-11-17T19:04:59.874Z |
| agent.started | 2026-11-17T19:07:46.471Z |
| later identical retry | 2026-11-17T19:07:51.001Z |
| expiry | 2026-11-17T19:06:59.751Z |

The approval **was consumed** and job `27d44c9d-adad-4d22-bf30-b05d59ed3e4d`
started. The later retry reached `consume()` after expiry. The old code checked
expiry first, overwrote `status: consumed` with `status: expired`, and returned
`APPROVAL_EXPIRED`. That is the user-visible "approved but still expired" error
and the actual lifecycle defect.

Evidence files:
- `<state>/approvals/7d3b7dff-9d48-424f-906b-e676ac30523a.json` (old status was overwritten to `expired`; `consumedAt` and `.lock` remain)
- `<state>/audit/audit-2026-11-16.jsonl` (old gateway process) and `audit-2026-11-17.jsonl` (local CLI)
- job record `27d44c9d-adad-4d22-bf30-b05d59ed3e4d`

## 2. State machine

```
                 approve                consume
    pending ───────────────▶ approved ─────────────▶ consumed
       │                        │
       │ deny                   │ revoke
       ▼                        ▼
    denied                   revoked

    pending/approved ── expiry at/after expiresAtMs ──▶ expired
```

Rules:

- `consumed`, `denied`, `revoked`, `expired` are **terminal and immutable**.
- `consume` validates payload hash and target before any state mutation.
- `pending` + expired → `expired`; `pending` + valid → `APPROVAL_PENDING`.
- `approved` + expired → `expired` (genuine missed window).
- `approved` + valid → atomically create the `.lock` marker, set `consumed`.
- A retry of a consumed approval always returns `APPROVAL_ALREADY_CONSUMED`,
  even after the original expiry, and never changes the record.
- `decide`/`revoke` never overwrite a terminal state.
- A per-approval transition lock serializes decide/revoke/consume.

## 3. Actionable errors

| Reason | Meaning |
|---|---|
| `APPROVAL_NOT_FOUND` | Unknown ID or invalid ID format |
| `APPROVAL_PENDING` | Still waiting for a local human decision |
| `APPROVAL_EXPIRED` | Pending/approved but the TTL elapsed before consumption |
| `APPROVAL_REVOKED` | Locally revoked |
| `APPROVAL_DENIED` | Locally denied |
| `APPROVAL_ALREADY_CONSUMED` | Single-use authorization already used |
| `APPROVAL_PAYLOAD_MISMATCH` | Different request payload |
| `APPROVAL_TARGET_MISMATCH` | Different project/agent/cwd target |
| `APPROVAL_ALREADY_<STATE>` | A late decision/revoke against a terminal state |

## 4. TTL and clock

- Policy default: **1800 seconds (30 minutes)**.
- Hard maximum: **3600 seconds (60 minutes)**, clamped by `ApprovalGate`.
- Sub-second TTL remains available to deterministic tests.
- Rationale for 30 minutes: the observed human decision took 46 s and 2 m 19 s;
  the first MCP repeat arrived at 5 m 13 s. Five minutes was shorter than the
  real round trip. The grant remains single-use, exact-payload, exact-target and
  locally approved; the longer window bounds convenience, not privilege.
- Clock: `expiresAtMs` is an absolute epoch millisecond value. The broker and
  `approve.mjs` run on the same host and compare numeric epochs, so UTC/local
  display conversion cannot change the decision. Tests inject a fake `now`.
- No expiry extension occurs after an approval has expired.

## 5. Exact workflow

1. MCP caller invokes `agent.run` without `approval_id`.
2. Broker returns `status=approval_required`, `approvalId`, `expiresAt`.
3. Human runs locally:
   ```powershell
   node gateway/approve.mjs <approvalId>
   # or
   node gateway/approve.mjs <approvalId> --approve
   ```
4. The CLI writes `status=approved`, `decidedAt`, `decidedBy` to the same
   authoritative state directory.
5. MCP caller repeats the identical call with `approval_id` within TTL.
6. Broker validates payload, target, status, expiry, then atomically consumes.
7. Exactly one agent process starts; audit records `approval.decision consumed`
   and `agent.started`.

Revoke/deny:
```powershell
node gateway/approve.mjs <approvalId> --deny
node gateway/approve.mjs <approvalId> --revoke
```

## 6. Availability preflight and 0767 forensic

`agent.run` performs a live forced agent probe before requesting or consuming an
approval. An unavailable agent returns `AGENT_UNAVAILABLE` and leaves the
approval `approved`; it does not create a `.lock` or `consumedAt`.

Approval `0767e9d1-b57e-4287-bbdb-9289e96808b3` is **approved only**, with no
consumption marker and no `consumedAt`. The retry failed the availability
preflight before consumption. It used the old 5-minute TTL and is past expiry;
do not reuse it.

## 7. Tests

```powershell
node scripts/test-approval-lifecycle.mjs
node scripts/test-control-plane.mjs
node scripts/test-orchestration.mjs
```

- `test-approval-lifecycle.mjs`: 18 deterministic checks, including the two
  incident patterns, payload/target mismatch, terminal-state immutability,
  pending vs expired, boundary, multi-process concurrency, pre-existing marker,
  restart and TTL policy.
- `test-control-plane.mjs`: 40 passed, 0 failed, 1 not tested.
- `test-orchestration.mjs`: 22 passed, 0 failed (real gateway + local CLI
  approval → agent job).
- `scripts/Test-Repository.ps1` runs the approval suite.

## 8. Independent review

Claude Code read-only review: **ACCEPTED**, no HIGH/MEDIUM code findings.
Round 1 accepted with a test-coverage finding (the concurrency test was
sequential). The test was replaced with five concurrent OS processes; exactly
one succeeds and four return `APPROVAL_ALREADY_CONSUMED`. Round 2 confirmed the
fix and the TTL/doc corrections.

## 9. Security impact

Preserved: local human approval, single-use, exact payload hash, exact target,
TTL, hard-deny, project/agent/role/scope binding, atomic state writes, audit.
Changed: an already-consumed approval is no longer reclassified as expired; the
TTL default is bounded at 30 minutes (max 60). A longer TTL increases the window
in which an unused approval exists, but it remains single-use and exact-bound.

## 10. 2026-12-04 — Approval V2: Read-Only Confinement & Operator UX

Chat_HAND v7 introduces `gateway/lib/read-only-confinement.mjs` with deny-by-default capability classification:

| Capability class | Examples | Approval requirement | Enforced boundary |
|---|---|---|---|
| `CONFINED_READ_ONLY` | `dwb_broker_status`, `dwb_session_status`, `workspace.inspect`, `workspace.read_file`, `workspace.search`, `workspace.diff`, same-session `workspace.job_status` / `workspace.get_artifact` / `jobs.list` / `jobs.wait` / `jobs.get_result`, `agent.list`, confined `workspace.run_command` (`git_status`, `git_diff_stat`) | None (when confinement enabled and no kill switch/manual override active) | Canonical `resolveInside` / `isInside`, symlink/junction denial, deny globs, fixed-arg no-shell plan, canonical executable root check, session/project isolation, audit logging |
| `SCOPED_WRITE` | `workspace.apply_patch`, `agent.run` (`role: writer`) | Explicit human approval, OR verified Tier-2 lease (`apply_patch`) / Writer Trust Grant (`agent.run`) | Exact payload/precondition hash, hard-deny paths, `protectedWriteGlobs`, branch/HEAD/scope/fingerprint re-verification |
| `APPROVAL_REQUIRED` | `workspace.run_tests`, `agent.run` (`role: read_only`), non-confined `workspace.run_command` | Explicit single-use local human approval | External CLI `read_only` agents cannot be OS-confined on Windows; `read_only` grants remain disabled |
| `PRIVILEGED` | Cross-session `workspace.job_status`, `workspace.get_artifact`, `jobs.wait`, `jobs.get_result`, `jobs.ack_result`, `agent.cancel` | Explicit single-use local human approval | Never auto-approved or granted via Trust Grant |
| `DENIED` | Unknown tools, arbitrary shell/package/deploy commands, file deletion | Always denied (`CAPABILITY_UNKNOWN` / `TOOL_NOT_ALLOWED` / `COMMAND_NOT_ALLOWED`) | Deny-by-default |

### Approval V2 UX Context

Every `approval_required` response and `node gateway/approve.mjs --list` entry now includes structured `context`: `project`, `sessionId`, `agentId`, `role`, `branch`, `head`, `requestedScope`, `whyApprovalRequired`, `trustGrant` applicability/reason, and an explicit `revokeAction` command.

### Reversibility

Confined read-only command execution (`workspace.run_command` for `git_status` / `git_diff_stat`) immediately reverts to manual approval when any of the following is set:
- `CHATHAND_CONFINED_READ_ONLY=0`
- `CHATHAND_AUTO_APPROVE=0`
- `<stateDir>/auto-approve.kill` file exists
- `<stateDir>/auto-approve.json` explicitly sets `{ "mode": "manual" }`
- `gateway/policy.json` sets `readOnlyConfinement.enabled: false` or `autoAllowConfinedReadCommands: false`
