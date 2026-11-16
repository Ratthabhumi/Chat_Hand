# EIMS Auto Job Relay (V6) — Design

Status: **IMPLEMENTED / TESTED LOCALLY**. Real ChatGPT scheduled follow-up is
**NOT** claimed here; see [Delivery](#7-delivery) and
[Acceptance](#10-acceptance).

Date: 2026-11-16 (Asia/Bangkok)

## 1. Problem

`agent.run` starts an agent job and returns immediately. Nothing observes the job:
the caller must poll `workspace.job_status`, then fetch the artifact by hand.
The MCP server itself owned the child process, so a server restart killed a
healthy agent job.

## 2. Platform boundary (proven, not assumed)

An external MCP gateway **cannot** inject an unsolicited assistant message into
an existing ChatGPT conversation.

- MCP 2025-06-18 `basic`: messages are request / response / notification.
  `notifications` are one-way protocol events; there is no "write a message into
  the conversation" primitive. `sampling` is a server-to-client **request** that
  the host may decline, not a conversation write.
- ChatGPT tool calls are request-scoped and observed to return within ~60 s
  (our own accepted run: 55.1 s, `evidence/v5-real-agents.json`).
- The supported mechanism that produces a new assistant turn in the *same* chat
  is a **Scheduled Task inside that chat** (`learn.chatgpt.com/docs/automations`),
  including "checking a long-running operation until it finishes".

Documentation disagrees on the minimum cadence (Learn describes minute-based
intervals; the Help Center article describes hourly). **The cadence has not been
verified on this account and is therefore not assumed.** The relay works with
any cadence the host actually offers.

Consequence: the relay delivers results **on demand** (`jobs.wait`,
`jobs.get_result`) and is **compatible** with a scheduled follow-up, but does not
depend on one.

## 3. Architecture

```text
ChatGPT ──(MCP stdio over tunnel)──> control-plane.mjs
                                        │  approval gate (unchanged)
                                        ▼
                                   job-store.mjs  ──> state/jobs/<project>/<job>.json
                                        │              state/artifacts/<project>/<job>/
                                        │              state/results/<project>/<job>.json
                                        ▼
                              agent-runner.mjs  (detached, survives MCP exit)
                                        │
                                        ▼
                              Claude Code / OpenCode
```

Three processes, one writer each:

| Process | Owns | Never does |
|---|---|---|
| `control-plane.mjs` | approvals, MCP tools, state transitions | write agent output |
| `job-monitor` (inside control-plane) | finalize/hash/scan, result envelope | spawn the agent |
| `agent-runner.mjs` | one agent child, stdout/stderr files, heartbeat, `exit.json` | approve, read MCP, listen on a socket |

The runner writes **only** inside its own job artifact directory, using a
run-token it received in the spec. It opens no listener, reads no MCP input
after startup, and executes exactly the argv it was given.

## 4. Lifecycle (one stored execution field, one delivery field)

`job.status` is the only stored execution field. There is no parallel `phase`.
Delivery is a separate, small dimension (`job.result.state`), because "the result
is available" and "the user acknowledged it" must never overwrite what actually
happened to the process.

```text
status:        queued -> running -> collecting -> completed
                                               | failed
                                               | timed_out
                                               | cancelled
                                               | interrupted

result.state:  none -> available -> acknowledged
```

Callers should read the derived `lifecycle` field, which composes both:

```text
queued -> running -> collecting -> completed|failed|timed_out|cancelled|interrupted
       -> result_available -> acknowledged
```

`result_available` means an envelope exists and is retrievable (true for failures
too, so evidence is never lost). `acknowledged` only happens through an explicit
`jobs.ack_result` call.

| Transition | Who | Guard |
|---|---|---|
| queued -> running | control-plane | runner spawned, `runner.json` written |
| running -> collecting | monitor | `exit.json` verifies against the run-token hash |
| collecting -> completed | monitor | exit 0, artifacts hashed, no scope violation, no sensitive output |
| collecting -> failed | monitor | exit != 0, scope violation, or sensitive output |
| collecting -> interrupted | control-plane | no verifiable exit and the process is proven gone (§5) |
| running -> cancelled | `agent.cancel` | agent tree killed, runner records the exit, monitor finalizes `cancelled` |
| running -> timed_out | runner + monitor | the runner's timeout is authoritative |
| result available -> acknowledged | `jobs.ack_result` | idempotent, explicit |

Retrieval metadata is separate from execution status:

| Event | Evidence | Field |
|---|---|---|
| artifact collected | monitor hashed both streams | `delivery.collectedAt` |
| result retrieved by host | `jobs.get_result` / `jobs.wait` returned content | `delivery.retrievedAt`, `retrievedBy` |
| acknowledged by user | explicit `jobs.ack_result` | `delivery.acknowledgedAt` |

The gateway never infers "the user saw it".

## 5. Durability

`agent-runner.mjs` is spawned `detached` with `unref()`, its own stdio set to
`ignore`, and writes the agent's stdout/stderr to **separate files by fd**
(`fs.openSync(..., 'a')`), not pipes. Nothing in the write path touches the MCP
server, so an MCP restart cannot break or kill a running agent.

Liveness and identity:

- `runner.json` — `runnerPid`, `agentPid`, `runTokenHash`, `startedAt`
- `heartbeat` — rewritten every 2 s
- `exit.json` — written atomically (`tmp` + rename) with both job ids, the
  `runTokenHash`, exit code, signal, timeout flag, truncation flag, byte counts

The raw run token is handed to the runner on stdin and is never written to disk.
Both the job record and the exit document carry only its SHA-256, so a file
dropped into the artifact directory cannot forge a completion without knowing
the token.

Adoption rules (monitor, every tick):

1. `exit.json` present and its token hash matches this job -> finalize
   (idempotent; duplicate completion events produce the same record).
2. No verifiable exit and heartbeat fresh (< `heartbeatStaleMs`) -> still running.
3. No verifiable exit and heartbeat stale for more than three ticks -> prove
   liveness, then interrupt. Partial artifacts are collected and hashed; the job
   is **never** reported successful.

Interruption safety, in order:

1. Re-read `exit.json`; a verifying late document wins over an interruption.
2. A live pid is only treated as *this job's* process when its Windows creation
   time falls inside a window around `startedAt` (PowerShell `StartTime`, cached
   for 60 s). A failed probe is never cached.
3. A verified-live runner is deferred three times before being killed, so a
   machine resuming from sleep can prove it is healthy instead of being killed.
4. If the process keeps surviving after the kill, the interruption is deferred
   again rather than releasing a writer lock a live agent still needs.
5. An unverified pid is treated as gone and is **never** killed: a recycled pid
   must not be terminated.
6. The writer lock is released last.

An interrupted job stays *reconcilable* for five minutes after `finishedAt`: if
an identity-matching exit document appears, the verdict is corrected to the real
outcome (`job.reconciled`). The reconcile path never kills anything, so it is
safe to retry on a timer.

Recovery matrix:

| Event | Behaviour | Verified |
|---|---|---|
| MCP server restart | agent keeps running; new server adopts the job | `relay.mcp_restart_survives` |
| Runner crash | job becomes `interrupted`; partial evidence kept | `relay.runner_crash_interrupted` |
| Runner crash after the exit was written | late exit reconciles the verdict | `relay.late_exit_reconciles_interruption` |
| Agent process crash | exit.json records non-zero exit; `failed` | `relay.agent_crash_failed` |
| Windows restart | `interrupted`; no claim of survival | documented, no auto-resume |
| Sleep/resume on the host | heartbeat looks stale; three deferrals let the runner recover | documented; not automated |
| Missing exit metadata | `interrupted` after stale window | `relay.missing_exit_interrupted` |
| Duplicate completion | idempotent finalize | `relay.duplicate_completion_idempotent` |
| Forged exit document | rejected; job keeps running | `relay.forged_exit_ignored` |

## 6. Artifacts

Layout `state/artifacts/<project>/<jobId>/`:

| File | Content |
|---|---|
| `stdout.log` | agent stdout only |
| `stderr.log` | agent stderr only |
| `manifest.json` | pre-job workspace manifest (scope verification) |
| `runner.json`, `heartbeat`, `exit.json`, `runner.log` | relay metadata |

Recorded per job: stdout path/size/sha256, stderr path/size/sha256, exit code,
signal, timestamps, `truncated`, `sensitiveOutput`, collection status.

- Both streams are hashed after the process is gone and after truncation is
  applied.
- The runner polls both stream sizes and kills the agent once the combined size
  passes `maxArtifactBytes`; such a job fails with `killReason: TRUNCATED` and
  the files are clipped to the cap before hashing.
- Credential-shaped output fails the job and withholds both artifacts
  (`ARTIFACT_WITHHELD_SENSITIVE`), including on the interruption path. The
  detector covers `sk-...` / `sk-ant-...`, Stripe `sk|rk_live|test_`,
  `ghp_`/`github_pat_`, `AKIA`, Slack `xox?-`, Google `AIza`, `Bearer` headers,
  JWTs and PEM private keys. A false positive fails the job, which is the safe
  direction; `\b` anchoring avoids matching kebab-case words such as
  `risk-management-and-compliance`.
- Chunked reads use `offsetBytes` / `maxBytes`, and every chunk response carries
  `sha256`, `totalBytes`, `returnedBytes`, `eof` so a caller can verify
  boundaries. A chunk whose bytes do not concatenate to the recorded hash is
  detectable.

Legacy compatibility: `workspace.get_artifact` still returns the combined
stdout+stderr view under `content`, so existing callers keep working.

## 7. Delivery

| Mechanism | Status | Notes |
|---|---|---|
| `jobs.wait` (bounded) | **implemented** | default 30 s, hard max 40 s, returns `still_running` + `retryAfterMs` |
| `jobs.get_result` | **implemented** | result envelope + chunked streams |
| `jobs.ack_result` | **implemented** | idempotent; records user acknowledgement |
| Scheduled Task inside the chat | **documented, not verified on this account** | supported by the host, cadence unknown; the relay exposes the tools it needs |
| Windows toast | **not implemented** | explicitly out of scope for V1; never to be reported as ChatGPT delivery |

`jobs.wait` is **optional**: `agent.run` never blocks. ChatGPT decides whether to
wait based on the expected duration and the host's timeout budget.

## 8. Session and project isolation

- `hostSessionId` comes only from `_meta["openai/session"]`; `originRequestId`
  from `openai/request_id`. Both are treated as **opaque correlation
  identifiers**. It is not proven that the session id is a stable conversation
  id, and no conversation id is derived from it.
- **Project isolation is the access boundary.** Session filtering is a scoping
  aid, not authentication: the id is host-supplied metadata, so a caller that can
  choose it can choose another value. `jobId` is a random UUID and is never a
  capability on its own.
- When the host omits a session id, the server uses a per-instance fallback
  (`local:<instanceId>`) and records `sessionSource: "local-fallback"`. Jobs from
  a previous instance therefore need the cross-session approval, which fails
  closed.
- Default reads (`jobs.list`, `jobs.wait`, `jobs.get_result`,
  `workspace.get_artifact`) require the caller's session to match
  `job.hostSessionId`.
- Cross-session access inside the same project is refused with
  `SESSION_SCOPE_DENIED` unless `cross_session: true` **and** a consumed
  single-use local approval is supplied. A different project is always
  `JOB_NOT_FOUND`.
- Session mismatch is audited (`session.denied`), never silently widened.

## 9. Security invariants

Unchanged from V5 and non-negotiable:

- local single-use approval for every `agent.run`, `workspace.apply_patch`,
  `workspace.run_tests`, `workspace.run_command`;
- writer role requires a scope and the single-writer lock;
- the runner only executes a job whose approval was already consumed;
- no new listener, no shell, no caller-supplied executable or argv;
- child environment stays allowlisted; prompt persists only as a hash;
- read-only monitoring never grants write authority.

Additional relay invariants: the runner accepts a spec containing a run token and
writes only under its own job directory; `jobs.*` are read-only except
`jobs.ack_result`, which changes delivery metadata only.

## 10. Acceptance

Must be demonstrated before the feature is called accepted:

1. Execution independent of the MCP request lifetime.
2. MCP restart does not kill a healthy agent.
3. Automatic status monitoring and artifact collection.
4. Result retrieval through MCP with integrity hashes.
5. Retrieval and summarisation by ChatGPT without user copy/paste.
6. Scheduled follow-up returns to the same chat **if the account offers it**.
7. Local notification is never described as ChatGPT delivery.
8. All existing orchestration regressions pass.

Items 1-4, 7, 8 are covered by `scripts/test-job-relay.mjs` and
`scripts/test-orchestration.mjs`. Item 6 requires the owner's ChatGPT account and
is recorded as `NOT TESTED` until it happens. Item 5 depends on 6 for the
asynchronous case and on `jobs.wait` for the synchronous case.

## 11. Compatibility

| Surface | Change |
|---|---|
| `agent.run` | response adds `lifecycle`, `sessionId`; still returns `jobId` + `poll` |
| `workspace.job_status` | `job.status` uses the execution vocabulary (`succeeded` -> `completed`) and adds `lifecycle`, `resultState`, `terminal` |
| `workspace.get_artifact` | added session guard, `sha256`, `stdout`/`stderr` split, `eof`; `content` unchanged |
| `agent.cancel` | unchanged contract; now kills the agent tree so the runner can record the exit |
| Command jobs (`run_tests`) | unchanged `passed`/`failed` vocabulary, still one combined `.log` |
| Existing approvals, locks, policy, audit | unchanged |

The `succeeded` -> `completed` rename is a deliberate contract change; the
orchestration harness was updated to assert the new vocabulary while keeping
every security assertion intact.

## 12. Limits

- Policy boundary, not an OS sandbox.
- A machine restart cannot be survived; such jobs are `interrupted`, never
  resumed.
- The monitor runs inside the MCP server, so no finalization happens while no
  server is running. Jobs that finish in that window are finalized at the next
  startup or first tool call.
- Interruption identity proof uses a PowerShell `StartTime` probe on Windows
  (about 0.3-2.5 s, cached for 60 s) and blocks the monitor tick while it runs.
  On a non-Windows host the probe returns nothing, so every recorded pid is
  treated as unverifiable: the job is interrupted without killing, which is safe
  but can leave a live agent writing.
- A sleep/resume recovery relies on the three deferrals, not on wall-clock
  reasoning; it is documented but not automated.
- Session id stability is unproven; cross-session access therefore requires an
  explicit local approval.
- Scheduled-task cadence is unverified.

## 13. Finalization status (2026-11-16)

| Item | Status | Evidence |
|---|---|---|
| Local MCP surface | **PASS** — 18 tools, exact names asserted, all four job tools callable | `scripts/Verify-EimsMcpSurface.mjs`, `evidence/v6-mcp-surface.json` |
| ChatGPT host catalog refresh | **NOT TESTED — user action** | The host caches the catalog; the local server cannot refresh it. Required: Plugins → EIMS Control Plane → refresh/reconnect, then confirm `jobs.*` appears. |
| Control-plane `NOT TESTED` case | **DOCUMENTED — environment limitation** | `deny.symlink_file_escape` needs `SeCreateSymbolicLinkPrivilege`; a direct probe reproduces "Administrator privilege required". The shared reparse-point deny path is covered by `deny.junction_escape` (PASS). |
| Relay suites on current code | **PASS** — 25/25, 22/22, 40 pass + 1 not tested | re-run 2026-11-16 |
| Real read-only agent | **PASS** — Claude Code, `still_running` at the 40 s bound, retrieved, acknowledged, worktree unchanged | `evidence/v6-real-relay-e2e.json`, `v6-real-relay-runs/` |
| Real writer agent (OpenCode) | **BLOCKED** — provider refuses the request ("requires more credits") | direct `opencode run --agent build` probe, exit 1 |
| Real writer agent (any agent) | **BLOCKED — human approval not executed** | approval `5cbe12e0…` remained `pending`; the local approve CLI was never run for the smoke state dir. The gate behaved correctly: nothing executed. |
| Unsolicited ChatGPT injection | **UNSUPPORTED** | platform boundary in §2 |
| Scheduled-task delivery | **NOT TESTED** | owner account only |

### New finding: hard-link read across the workspace boundary

A hard link created **inside** the workspace to a file **outside** it is readable
through `workspace.read_file`; the outside file's content is returned. Hard links
need no privilege on the same volume, so this does not require the symlink
privilege.

Reproduced with a disposable workspace (`workspace.read_file` returned
`OUTSIDE-MARKER-9f2`). This is a property of the V4 path guard, not of the relay.
It is not a code-execution or write path, and creating the link already requires
local write access on that volume. It is recorded as a residual risk for an
explicit decision; the guard was deliberately not changed, because a naive fix
(rejecting every file with `nlink > 1`) would reject legitimate files and change
unrelated behaviour.

### Writer smoke is the only remaining acceptance gate

`node scripts/Smoke-EimsWriterRelay.mjs --request` prints the approval command and
writes a double-clickable `approve.cmd`. After a human runs it,
`--complete <approvalId>` proves: approval-gated start, scope enforcement, lock
acquisition, detached runner, monitor completion, split artifacts, exit code,
SHA-256, exact result retrieval, acknowledgement, lock release, and no
out-of-scope worktree change.
