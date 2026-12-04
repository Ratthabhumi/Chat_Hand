# MCP Ecosystem Integration — Chat_HAND

Date: 2026-11-17
Clients: Claude Code `2.1.323`, OpenCode `2.3.0`
Runtime: Node `v24.14.1`, npm `11.11.0`

## Integration matrix

| Server | Claude Code | OpenCode | Connected | Tools discovered | Invocation verified | Permissions verified |
|---|---|---|---|---|---|---|
| GitHub MCP | pre-existing plugin `plugin:github:github` fails with `Authorization header is badly formatted` | not configured | **BLOCKED** | no | no | read-only intent; no token supplied |
| Context7 | `claude.ai Context7` connector | local `context7` remote | **PASS** | yes | OpenCode `resolve-library-id` + `query-docs` succeeded; Claude connector health only | docs lookup only |
| Supabase MCP | `claude.ai Supabase` connector | local `supabase` remote | **PARTIAL** | Claude connected; OpenCode `needs authentication` | not verified | no EIMS credentials; no project access |
| Sequential Thinking | user-scope `sequential-thinking` | global `sequential-thinking` | **PASS** | yes | both clients called `sequentialthinking` successfully | no external privileges |
| Memory | user-scope `memory` | global `memory` | **PASS** | yes | both clients called memory tools; persistence across restart verified | synthetic data only |

## Versions and commands

- Sequential Thinking: `@modelcontextprotocol/server-sequential-thinking@2.1.1` (`engines.node >=24`)
- Memory: `@modelcontextprotocol/server-memory@2.1.1` (`engines.node >=24`)
- Context7 remote: `https://mcp.context7.com/mcp`
- Supabase remote: `https://mcp.supabase.com/mcp`

Claude Code user-scope entries:

```powershell
claude mcp add -s user sequential-thinking -- npx -y @modelcontextprotocol/server-sequential-thinking@2.1.1
claude mcp add -s user memory -e MEMORY_FILE_PATH=$env:LOCALAPPDATA\ChatHandMCP\memory-chathand.json -- npx -y @modelcontextprotocol/server-memory@2.1.1
claude mcp list
```

OpenCode global entries (`~/.config/opencode/opencode.jsonc`):

```powershell
opencode mcp add context7 --url https://mcp.context7.com/mcp --global
opencode mcp add supabase --url https://mcp.supabase.com/mcp --global
opencode mcp add sequential-thinking --global -- npx -y @modelcontextprotocol/server-sequential-thinking@2.1.1
opencode mcp add memory --global --env MEMORY_FILE_PATH=$env:LOCALAPPDATA\ChatHandMCP\memory-chathand.json -- npx -y @modelcontextprotocol/server-memory@2.1.1
opencode mcp list
```

## Verification evidence

- Claude Code `mcp list`: Context7 connected, Supabase connected, sequential-thinking connected, memory connected.
- OpenCode `mcp list`: browse connected, context7 connected, memory connected, sequential-thinking connected, supabase needs authentication, fablecut failed (pre-existing broken path).
- OpenCode Context7:
  - `resolve-library-id("Express")` returned `/websites/expressjs`, `/expressjs/express`, etc.
  - `query-docs("/expressjs/express", "GET route with path parameter")` returned current Express docs and code.
- OpenCode Memory: `create_entities` → `search_nodes` → `delete_entities` succeeded.
- Claude Code Memory: `mcp__memory__read_graph` returned `{"entities":[],"relations":[]}`.
- Claude Code Sequential Thinking: `mcp__sequential-thinking__sequentialthinking` returned `{"thoughtNumber":1,"totalThoughts":1,"nextThoughtNeeded":false,...}`.
- Memory persistence on the configured path: create → process exit → read returned the synthetic entity → delete succeeded.
- Direct stdio verifier: `scripts/verify-mcp-stdio.mjs` (initialize, tools/list, tools/call) for both npm servers.

## Configuration preservation

- Existing Claude Code entries and claude.ai connectors were preserved.
- Existing OpenCode `browse` was preserved.
- Existing OpenCode `fablecut` entry is broken because its target file is missing. It was **not** modified; it is unrelated to this task.
- No duplicate implementations were added.
- No global npm installs were performed; `npx` with pinned versions is used.
- Context7 uses the supported remote endpoint; no local Node install.

## Security boundaries

- GitHub was not given a token and no write tools were enabled. It is **BLOCKED** pending a read-only credential/OAuth action by the user.
- Supabase OpenCode requires authentication; no Supabase project credential or EIMS operational credential was used. It is **BLOCKED** for OpenCode invocation.
- Memory contains synthetic acceptance data only; the synthetic entry was deleted. EIMS Engineering Memory remains in the EIMS repository and is not stored in this MCP memory file.
- MCP output (GitHub files, docs, issues) is untrusted input. It never changes Chat_HAND authorization decisions.

## Recovery

```powershell
claude mcp get sequential-thinking
claude mcp get memory
claude mcp remove sequential-thinking
claude mcp remove memory

opencode mcp list
opencode mcp auth supabase
opencode mcp logout supabase
```

Memory file: `%LOCALAPPDATA%\ChatHandMCP\memory-chathand.json`. Back it up before editing; it is a local JSON graph.

## Remaining gaps

1. GitHub MCP needs a read-only credential/OAuth; no tools were available to verify.
2. Supabase MCP needs authentication in OpenCode; Claude Code connector health is connected but no project invocation was attempted.
3. Claude Code Context7/Supabase connector tool invocation was not directly exercised; only health was verified. OpenCode Context7 invocation is verified.
4. The pre-existing `fablecut` OpenCode server is broken; it was preserved and is out of scope.
5. Chat_HAND cannot push an unsolicited result into a ChatGPT conversation: the MCP server advertises only `tools`. Results are durable and discoverable through `jobs.wait` / `jobs.get_result` / `jobs.list { unacknowledged: true }`; the caller must follow up. A scheduled task inside the chat is host-supported but its cadence is not verified on this account.

## 2026-12-04 — Chat_HAND v7 MCP Tool Catalog & Host Compatibility

- **Protocol-correct static registry (`gateway/lib/mcp-catalog.mjs`):** The Chat_HAND control plane exposes an immutable 18-tool allowlist during process lifetime and truthfully advertises `capabilities.tools.listChanged: false`. It does not pretend dynamic runtime tool mutation is active.
- **Controlled dynamic mode support (tested in isolation):** `createToolCatalog(tools, { dynamic: true })` supports atomic updates, deterministic SHA-256 `catalogHash`, no-op suppression, and JSON-RPC `notifications/tools/list_changed` emission (without an `id` member) for future dynamic surfaces, verified by `scripts/test-mcp-catalog.mjs`.
- **JSON-RPC notification & cancellation handling:** Incoming notifications (`notifications/initialized`, `notifications/cancelled`, and unknown notifications) never receive JSON-RPC responses and preserve request/response correlation.
- **ChatGPT host compatibility (honest boundary):**
  - OpenAI documentation (updated Dec 1, 2026) describes a workspace-level **"Use dynamic tools"** option for ChatGPT Business/Enterprise/Edu custom MCP connections; otherwise ChatGPT uses a shared frozen snapshot until an admin refreshes.
  - The existing EIMS Control Plane Plugin (`plugin_asdk_app_6afa5e5dc2688191acd314975fc3e214`, App `asdk_app_6afa5e5dc2688191acd314975fc3e214`) is **USER-scoped and PRIVATE** with no MCP config or dynamic-tools field in its package. Do not recreate or replace it.
  - Whether ChatGPT automatically refetches `tools/list` for this USER-scoped PRIVATE App — or whether Workspace Admin "Use dynamic tools" applies to it — is **UNKNOWN** until directly observed in a controlled test on a disposable server/app.
  - `dwb_broker_status` and `dwb_session_status` report `hostCatalogFreshness: "UNKNOWN"` (`host_catalog_unknown` active) and `hostCallableExposure: { status: "UNKNOWN", verifiedByHostInvocation: false }` whenever host state is not directly observed, even when broker and tunnel report HTTP 200.
  - To prevent the 14-vs-18 reporting mismatch, broker/session status now strictly separates `registeredTools` (authoritative server registry), `sessionListedTools` (tools actually served via `tools/list` in that session; `null` until `tools/list` is called, audited via `mcp.tools_list_served`), `sessionVerifiedCallableTools` (tools actually invoked via `tools/call` in that session), and `diagnostics.jobsToolsExposure` (per-tool matrix for `jobs.list`, `jobs.wait`, `jobs.get_result`, `jobs.ack_result`). Manual Refresh in ChatGPT App settings remains required on the host side if ChatGPT holds a stale 14-tool snapshot.
