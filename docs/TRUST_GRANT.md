# One-time Local Trust Grant

Date: 2026-11-18

## 1. Purpose

A Trust Grant removes repeated PowerShell approval for **routine EIMS agent
work** while keeping the approval boundary intact. It is deliberately narrow:

- it is created only by a human running `gateway/trust-grant.mjs` on this host,
  in an interactive terminal, after typing the exact phrase `TRUST`;
- it is not an MCP tool, so an MCP caller cannot create, modify, renew or revoke
  its own authority;
- it authorizes only `agent.run` for one exact project / branch / HEAD / agent /
  role / scope / **agent-definition fingerprint** / **routing fingerprint** /
  policy version;
- it expires and can be revoked immediately;
- it never covers the Chat_HAND control plane, gateway, policy, agent
  instruction/config files, the EIMS Agent Monitor, or Chat_HAND scripts.

The feature is off by default: no grant exists until an owner explicitly
creates one locally. Without `trust_grant_id`, every run follows the existing
single-use local approval path.

## 2. Create a grant

Run locally on the host, from the Chat_HAND repository, in a real terminal:

```powershell
node gateway/trust-grant.mjs create `
  --project eims `
  --agent opencode `
  --role writer `
  --scope src/eims_feature `
  --minutes 120 `
  --max-uses 20 `
  --max-timeout 600
```

The CLI resolves the project profile, canonical workspace realpath, current
branch and HEAD, reloads `agents.json` and `model-routing.json`, validates
agent/role/scope, prints the exact binding, and asks the operator to type
`TRUST`. Creation requires `stdin.isTTY`; a non-interactive process is refused
before any grant file is written. **`--yes` is not accepted for creation** — a
script or agent cannot mint authority. The accepted confirmation method is
recorded in audit as `interactive_tty_typed_phrase`. The CLI re-reads branch,
HEAD and the agent/routing bindings after the prompt; if any of them changed
while the operator was typing, it refuses rather than minting a stale grant.

`read_only` grants are **disabled** in this build. The gateway has no read
confinement that could enforce a read-only scope, so a `read_only` grant would
assert a boundary that does not exist. Manual `read_only` agent runs continue to
use the normal human approval path.

## 3. Use a grant from MCP

`agent.run` accepts `trust_grant_id` (mutually exclusive with `approval_id`):

```json
{
  "project": "eims",
  "agentId": "opencode",
  "role": "writer",
  "scope": ["src/eims_feature"],
  "cwd": "src/eims_feature",
  "prompt": "...",
  "timeoutSec": 600,
  "trust_grant_id": "<grant-id>"
}
```

When the grant matches, the response is `status: "started"` with
`authorization: "trust_grant"`, a non-reversible `trustGrantRef`, and **no
approvalId**. Without a grant, the existing `approval_required` flow is
unchanged.

The raw grant id is bearer authority. It is kept in the local audit record and
is the value the owner passes on the next call, but agent responses, job
summaries and `job.json` expose only `trustGrantRef` (a 16-hex SHA-256 prefix).
Do not paste a grant id into chat or logs. MCP session metadata
(`_meta.openai/session`) is opaque correlation data, not an authenticated
identity, so grants are **not** bound to it.

## 4. Bindings and fail-closed checks

A rule mismatch returns `TRUST_GRANT_DENIED` with one actionable reason; it does
not silently fall back to a manual approval. Grants created by an earlier build
without agent/routing fingerprints fail closed (`GRANT_AGENT_DRIFT` or
`GRANT_ROUTING_DRIFT`) and must be recreated locally by the owner:

| Check | Failure |
|---|---|
| HMAC integrity | `GRANT_INTEGRITY_FAILED` |
| status | `GRANT_REVOKED` / `GRANT_NOT_ACTIVE` |
| expiry | `GRANT_EXPIRED` |
| policy version | `GRANT_POLICY_DRIFT` |
| project | `GRANT_PROJECT_MISMATCH` |
| workspace realpath | `GRANT_WORKSPACE_MISMATCH` |
| branch / HEAD | `GRANT_BRANCH_MISMATCH` / `GRANT_HEAD_MISMATCH` |
| agent / role | `GRANT_AGENT_MISMATCH` / `GRANT_ROLE_MISMATCH` |
| read-only grant | `GRANT_READ_ONLY_DISABLED` |
| agent definition | `GRANT_AGENT_DRIFT` |
| routing manifest/model | `GRANT_ROUTING_DRIFT` |
| operation | `GRANT_OPERATION_NOT_ALLOWED` |
| timeout | `GRANT_TIMEOUT_LIMIT` |
| use count | `GRANT_USE_LIMIT` |
| writer scope | `GRANT_SCOPE_REQUIRED` / `GRANT_SCOPE_OUTSIDE` / `GRANT_SCOPE_HARD_DENIED` |

Branch/HEAD and the agent/routing fingerprints are re-read from disk
immediately **before the consuming use**, and again at the **agent-spawn**
boundary. The registry/routing files are reloaded for this check; an in-memory
plan that no longer matches disk also fails closed. A drift discovered after
the use is consumed denies the spawn (the use is not refunded).

Scope paths are resolved inside the canonical workspace with `resolveInside`, so
`..`, absolute paths, drive letters, NUL bytes, UNC/device paths, symlink
escapes and non-canonical forms are rejected.

## 5. Hard-deny boundary

The hard-deny check is applied to **every path segment**, not just the first
component of the scope string. A grant can never include or change:

- `.git/`, `.gitmodules`, `.gitattributes`, `.gitconfig`, `.github/`, `.husky/`;
- agent instruction/config surfaces: `.claude/`, `CLAUDE.md`, `AGENTS.md`,
  `.mcp.json`, `.opencode/`, `opencode.json[c|5]`;
- `.env*` (except `.env.example`, `.env.sample`, `.env.template`), `*.pem`,
  `*.key`, `*.pfx`, `*.p12`, `*.dpapi`, `id_rsa*`, `id_ed25519*`,
  `credentials*.json`, `secrets/`, `.aws/`, `.ssh/`, `pgdata/`, `minio-data/`,
  `production/`, `prod-data/`;
- Chat_HAND gateway/control-plane files: any `gateway/` segment,
  `control-plane.mjs`, `policy.json`, `agents.json`, `model-routing*.json`,
  `approve.mjs`, `local-control.mjs`, `trust-grant.mjs`, `auto-approve.*`;
- the EIMS `scripts/agent-monitor/` scope and `Watch-EimsAgentJobs.ps1`;
- the Chat_HAND workspace itself (the CLI refuses it), and Chat_HAND `scripts/`
  when that workspace is somehow selected.

The same segment check is applied after a job to **every changed path under the
granted scope**. For example, a grant scoped to `src/` fails the job if the
agent creates `src/nested/.claude/settings.json` or `src/.git/config`, even
though the top-level scope string was ordinary code. Ordinary workspace code
scopes (`src/`, `lib/`, `tests/`, `scripts/build.ps1`, ...) remain usable.

## 6. Revoke, inspect, expire

```powershell
node gateway/trust-grant.mjs list
node gateway/trust-grant.mjs show <grantId>
node gateway/trust-grant.mjs revoke <grantId>
node gateway/trust-grant.mjs revoke-all
```

Revocation is read on every use, so it blocks **new** uses immediately. It is
not a kill switch: already-running agent jobs continue unless separately
cancelled with `agent.cancel`. Expiry is checked before each use; a use cannot
extend a grant.

`uses` is incremented atomically under a per-grant lock. Lock release requires
the exact owner token, and stale takeover only removes the exact token observed
under a reclaim guard; a fresh lock is never stolen. Contention waits on awaited
timers, not `Atomics.wait`, so the gateway event loop keeps serving other work.

Limits (this build):

- expiry: 1–1440 minutes; default 120;
- uses: 1–50; default 20;
- job timeout: 10–900 seconds; default 600;
- operation: `agent.run` only;
- role: `writer` only.

## 7. Audit

Every path emits append-only audit records:

- `trust_grant.created` (grant id/ref, project, agent, role, scope, operations,
  branch, head, policy version, routing policy version, agent/routing
  fingerprints, expiry, max uses, max timeout, creator, confirmation method,
  result `created`);
- `trust_grant.used` (grant id/ref, project, agent, role, grant scope, cwd,
  timeout, branch, head, policy version, uses/maxUses, expiry, job id, result
  `authorized`);
- `trust_grant.denied` (grant id and the exact reason, result `denied`);
- `trust_grant.revoked` (grant id/ref, project/agent/role, note, use counts,
  confirmation method, result `revoked`);
- `agent.started` includes `trustGrantId` and `authMode: trust_grant` (local
  audit only; agent responses and job summaries expose `trustGrantRef`).

Creation and use emit their required audit record **before** the grant becomes
active or the use is consumed. If audit is unavailable, creation fails without
writing a grant and use returns `GRANT_AUDIT_FAILED` without consuming a use.
Revocation is applied first (the safe direction) and reports an audit warning
if the record cannot be written. No audit entry contains the prompt, argv,
environment, or credential values; the audit chain remains secret-redacting and
hash-chained.

## 8. Security properties and residual risk

- The first grant requires an explicit human local action; there is no
  `--yes`, global auto-approve switch, or MCP creation path.
- A grant cannot authorize its own creation, modification, renewal or
  revocation.
- Grant use never bypasses agent availability, writer locks, scope verification,
  hard-deny paths, single-use approvals for everything outside the grant,
  commit/push/deploy restrictions, or the no-auto-remediation rule.
- HMAC is integrity against accidental edits and casual tampering, **not an OS
  boundary**. A process running as the same Windows user can read
  `trust-grant.key`. This is the same documented residual risk as ALAP leases.
- A grant consumed for a job that later fails or is denied at the spawn boundary
  is not refunded; `uses` counts authorized starts.
- Grant ids are bearer authority. Minimize exposure by using `trustGrantRef`;
  possession of the raw id plus the other bound facts is sufficient to consume
  a use.
- The workspace snapshot excludes `policy.skipDirectoryNames` (except `.git`);
  see `docs/AUTO_JOB_RELAY.md`. Do not put writable source inside a skipped
  directory when its integrity matters.
- Scope/hard-deny enforcement is **post-hoc detection**, not a sandbox. A
  forbidden write is detected after the agent exits and the job is marked failed,
  but the write is not reverted. Writes outside the project workspace (for
  example into `Chat_HAND/gateway` or the control-plane state directory) are not
  observed by the snapshot at all. For unattended grant use, keep the workspace
  and OS permissions as the actual containment boundary; the grant is an
  approval/authorization control, not an OS sandbox.
- The grant is a one-time local authorization record, not a commitment that a
  job cannot fail; a consumed use is not refunded when a later step fails.

## 9. Tests

```powershell
node scripts/test-trust-grant.mjs
```

The suite uses a disposable git repository, disposable state directory and
synthetic agents only. It covers valid create/verify, tamper/integrity,
project/branch/HEAD/agent/role binding, agent/routing fingerprint drift, scope
escape and every-segment hard-deny, nested changed-path hard-deny, read-only
grant refusal (including a legacy record), policy drift, expiry, revocation,
use limits and two-process concurrency, audit-required creation/use, lock owner
token and stale takeover, absence of a grant tool in the MCP surface, CLI
non-interactive/`--yes` refusal, grant use with no approval record, out-of-scope
denial, approval/grant conflict, grant-id minimization in responses/job
summaries, manual read_only approval, and audit correlation.

Run it through a temporary-copy verifier; it writes
`evidence/trust-grant-acceptance.json`.

## 10. 2026-12-04 — Chat_HAND v7 Hardening

- **Post-creation symlink/junction re-canonicalization:** Every `verify()` and `use()` call re-canonicalizes requested `scope` paths against `record.workspaceRealPath` via `resolveInside`. A directory junction or symlink planted inside an approved scope directory after grant creation fails closed with `GRANT_SCOPE_INVALID:PATH_REPARSE_ESCAPE`.
- **Project-level write protection (`protectedWriteGlobs`):** Profiles such as `1st_tour` declare protected research paths (`raw_evidence/`, `oos/`, `oos_consumed/`, `research_dossiers/`, `risk_policy/`). Attempting to target those paths through a Writer Trust Grant fails closed with `GRANT_SCOPE_PROTECTED_BY_PROJECT`.
- **Non-Git workspaces fail closed:** Workspaces without a Git repository (including `1st_tour` until initialized) cannot mint or use branch/HEAD-bound Writer Trust Grants (`GRANT_REPO_UNAVAILABLE`); `approval_required` UX explains this explicitly.
- **Verification:** Covered by `scripts/test-trust-grant.mjs` (30 checks), `scripts/test-approval-v2.mjs` (11 checks), and `scripts/test-1st-tour-integration.mjs` (8 checks).
