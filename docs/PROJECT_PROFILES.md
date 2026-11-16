# Project Profiles (Multi-Project Reuse)

DWB is installed once. Each project is a profile; profiles are isolated from each
other for paths, approvals, locks, jobs, artifacts and audit context.

## Files

- `gateway/projects/eims.json` — the first enabled profile.
- `gateway/projects/_template.json` — disabled template; never loaded as a project.
- `gateway/agents.json` — shared agent registry.

Select a project with the `project` argument on any workspace tool (default
`eims`) or with `CHATHAND_PROJECT` at process start. Disabled profiles are
rejected with `PROJECT_DISABLED`.

## Profile fields

| Field | Meaning |
|---|---|
| `id` | stable project id (`[a-z0-9_-]`) |
| `displayName` | audit/report label |
| `enabled` | false = registered but not selectable |
| `workspace` | canonical workspace root; resolved with `realpath` |
| `testRoots` | allowed pytest roots for `workspace.run_tests` |
| `testInterpreter` | optional venv python for pytest |
| `denyFileGlobs` / `allowFileGlobs` | path policy; allow beats deny |
| `allowedCommands` | subset of the generic command ids (git/test) |
| `allowedAgents` | agent ids usable in this project |
| `allowedRoles` | `read_only`, `writer` |
| `instructions` | project instruction entry points (AGENTS.md, memory index) |
| `artifactRetentionDays` | retention intent for operators |

## Isolation rules

- Every path is canonicalized against the selected profile root; `..`, UNC,
  device namespace, ADS, junctions and symlinks are rejected as before.
- Denied directories are skipped for inspect/search and refused for reads/writes.
- Approvals are bound to the project id and payload hash; a project cannot reuse
  another project's approval.
- Writer locks are stored per project; equal scopes in different projects do not
  conflict.
- Job records and artifacts live under `<state>/jobs/<project>` and
  `<state>/artifacts/<project>`; artifact reads are checked against the project
  root.
- Audit records include `projectId` where relevant.

## Onboarding

1. Copy `_template.json` to `<id>.json`.
2. Set `workspace` to the canonical absolute path.
3. Define deny/allow globs and test roots.
4. Choose allowed agents, roles, commands.
5. Keep `enabled: false` until owner approval.
6. Enable and run a read-only smoke task.
7. Verify that another project cannot read, write or fetch this project's
   artifacts.
8. Only then enable `writer` role.

Do not auto-register directories. Do not enable a profile with an empty or
user-writable root without review. Do not copy EIMS domain instructions into
generic DWB documentation; link the project's own AGENTS.md instead.

## Example profile (minimal)

```json
{
  "id": "example",
  "displayName": "Example",
  "enabled": false,
  "workspace": "C:\\work\\example",
  "testRoots": ["tests"],
  "denyFileGlobs": [".env", "*.key", ".git", ".git/**", "**/secrets/**"],
  "allowFileGlobs": [".env.example"],
  "allowedCommands": ["git_status", "git_diff_stat"],
  "allowedAgents": ["claude_code", "opencode"],
  "allowedRoles": ["read_only"],
  "instructions": ["AGENTS.md"]
}
```
