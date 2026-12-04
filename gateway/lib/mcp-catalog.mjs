// MCP Tool Catalog registry and protocol lifecycle helper for Chat_HAND v7.
//
// Responsibilities:
//   - Maintain the authoritative server tool inventory and deterministic SHA-256 hash.
//   - Declare capabilities.tools.listChanged truthfully:
//       * false when the registry is immutable during process lifetime (default).
//       * true ONLY when dynamic updates are explicitly enabled and notifications
//         are actually emitted on effective inventory changes.
//   - Distinguish JSON-RPC requests vs notifications cleanly (never reply to a
//     notification; track cancellations per connection without cross-session leakage).
//   - Track per-session observed catalog hashes so diagnostics can separate
//     server registry state, session exposure, and unobserved host catalog state.

import { createHash } from 'node:crypto';
import { stableStringify } from './audit.mjs';

const MAX_TRACKED_SESSIONS = 256;
const MAX_CANCELLED_IDS = 512;

export function classifyJsonRpcMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { kind: 'invalid', reason: 'NOT_OBJECT' };
  }
  if (message.jsonrpc !== '2.0') {
    return { kind: 'invalid', reason: 'INVALID_JSONRPC_VERSION' };
  }
  if (typeof message.method !== 'string' || !message.method.trim()) {
    return { kind: 'invalid', reason: 'METHOD_REQUIRED' };
  }
  // Per JSON-RPC 2.0: a Notification is a Request object without an "id" member.
  if (!Object.prototype.hasOwnProperty.call(message, 'id') || message.id === undefined) {
    return { kind: 'notification', method: message.method, params: message.params };
  }
  if (message.id === null || (typeof message.id !== 'string' && typeof message.id !== 'number')) {
    return { kind: 'invalid', reason: 'INVALID_ID_TYPE' };
  }
  return { kind: 'request', id: message.id, method: message.method, params: message.params };
}

function validateToolList(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error('CATALOG_TOOLS_REQUIRED');
  }
  const seen = new Set();
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') throw new Error('CATALOG_TOOL_INVALID');
    if (typeof tool.name !== 'string' || !/^[A-Za-z0-9_.-]{1,120}$/.test(tool.name)) {
      throw new Error(`CATALOG_TOOL_NAME_INVALID:${String(tool?.name || '')}`);
    }
    if (seen.has(tool.name)) {
      throw new Error(`CATALOG_TOOL_DUPLICATE:${tool.name}`);
    }
    seen.add(tool.name);
    if (!tool.inputSchema || tool.inputSchema.type !== 'object') {
      throw new Error(`CATALOG_TOOL_SCHEMA_INVALID:${tool.name}`);
    }
  }
}

function deepCloneFrozen(tools) {
  const cloned = JSON.parse(JSON.stringify(tools));
  return Object.freeze(cloned.map((tool) => Object.freeze(tool)));
}

export function computeCatalogHash(tools) {
  const normalized = [...tools]
    .map((tool) => ({
      name: tool.name,
      description: tool.description || '',
      annotations: tool.annotations || null,
      inputSchema: tool.inputSchema || null
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return createHash('sha256').update(stableStringify(normalized)).digest('hex');
}

function evictOldest(map, maxSize) {
  while (map.size > maxSize) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
}

export function createToolCatalog(initialTools, {
  dynamic = false,
  onNotify = null,
  onAudit = null
} = {}) {
  validateToolList(initialTools);

  let currentTools = deepCloneFrozen(initialTools);
  let currentNames = new Set(currentTools.map((t) => t.name));
  let currentHash = computeCatalogHash(currentTools);
  let catalogVersion = 1;
  let lastChangedAt = new Date().toISOString();
  let notificationsEmitted = 0;
  let unknownNotifications = 0;
  let initialized = false;
  let initializedAt = null;
  let protocolVersion = null;

  // Per-session observed catalog state (sessionId -> { catalogHash, catalogVersion, listedAt, projectId })
  const sessions = new Map();
  // Bounded FIFO set of cancelled JSON-RPC request IDs on this transport connection.
  const cancelledIds = new Map();

  const audit = (entry) => {
    if (typeof onAudit === 'function') {
      try { onAudit(entry); } catch { /* diagnostics never crash protocol */ }
    }
  };

  function getCapabilities() {
    return {
      tools: {
        listChanged: Boolean(dynamic)
      }
    };
  }

  function listTools({ sessionId = null, projectId = null } = {}) {
    const names = currentTools.map((t) => t.name);
    if (sessionId) {
      const existing = sessions.get(sessionId);
      sessions.set(sessionId, {
        catalogHash: currentHash,
        catalogVersion,
        listedAt: new Date().toISOString(),
        listedTools: [...names],
        verifiedCallableTools: existing?.verifiedCallableTools || new Set(),
        projectId: projectId || existing?.projectId || null
      });
      evictOldest(sessions, MAX_TRACKED_SESSIONS);
    }
    audit({
      event: 'mcp.tools_list_served',
      sessionId,
      catalogVersion,
      catalogHash: currentHash,
      toolCount: names.length,
      result: 'ok'
    });
    return currentTools;
  }

  function recordToolCall(toolName, { sessionId = null } = {}) {
    if (!sessionId || !toolName) return;
    const existing = sessions.get(sessionId) || {
      catalogHash: null,
      catalogVersion: null,
      listedAt: null,
      listedTools: null,
      verifiedCallableTools: new Set(),
      projectId: null
    };
    existing.verifiedCallableTools.add(toolName);
    sessions.set(sessionId, existing);
    evictOldest(sessions, MAX_TRACKED_SESSIONS);
  }

  function getRegisteredTools() {
    return currentTools;
  }

  function hasTool(name) {
    return currentNames.has(name);
  }

  function recordInitialize({ requestedProtocolVersion = '2025-06-18', sessionId = null } = {}) {
    protocolVersion = requestedProtocolVersion || '2025-06-18';
    initialized = true;
    initializedAt = new Date().toISOString();
    if (sessionId && !sessions.has(sessionId)) {
      sessions.set(sessionId, {
        catalogHash: null,
        catalogVersion: null,
        listedAt: null,
        listedTools: null,
        verifiedCallableTools: new Set(),
        projectId: null
      });
      evictOldest(sessions, MAX_TRACKED_SESSIONS);
    }
    return {
      protocolVersion,
      capabilities: getCapabilities()
    };
  }

  /**
   * Atomically update the effective tool inventory.
   * Only available when dynamic === true. Emits notifications/tools/list_changed
   * ONLY when the effective tool inventory actually changed and the connection
   * is initialized. Never emits a JSON-RPC response id.
   */
  function updateTools(nextTools, { targetSessionId = null } = {}) {
    if (!dynamic) {
      throw new Error('CATALOG_IMMUTABLE');
    }
    validateToolList(nextTools);
    const frozen = deepCloneFrozen(nextTools);
    const nextHash = computeCatalogHash(frozen);
    if (nextHash === currentHash) {
      return {
        changed: false,
        version: catalogVersion,
        hash: currentHash,
        notified: false
      };
    }

    // Atomic swap of inventory + lookup set + fingerprint + version.
    currentTools = frozen;
    currentNames = new Set(frozen.map((t) => t.name));
    currentHash = nextHash;
    catalogVersion += 1;
    lastChangedAt = new Date().toISOString();

    let notified = false;
    if (initialized && typeof onNotify === 'function') {
      const notification = {
        jsonrpc: '2.0',
        method: 'notifications/tools/list_changed'
      };
      onNotify(notification, { targetSessionId, catalogVersion, catalogHash: currentHash });
      notificationsEmitted += 1;
      notified = true;
    }

    audit({
      event: 'mcp.catalog_changed',
      catalogVersion,
      catalogHash: currentHash,
      toolCount: currentTools.length,
      notified,
      result: 'ok'
    });

    return {
      changed: true,
      version: catalogVersion,
      hash: currentHash,
      notified
    };
  }

  /**
   * Handle any incoming JSON-RPC notification without producing a JSON-RPC response.
   */
  function handleNotification(method, params, { sessionId = null } = {}) {
    if (method === 'notifications/initialized') {
      initialized = true;
      initializedAt = initializedAt || new Date().toISOString();
      audit({ event: 'mcp.notification', method, sessionId, handled: true, result: 'ok' });
      return { handled: true, type: 'initialized' };
    }

    if (method === 'notifications/cancelled') {
      const requestId = params && params.requestId !== undefined ? String(params.requestId) : null;
      const reason = typeof params?.reason === 'string' ? params.reason.slice(0, 200) : null;
      if (requestId) {
        cancelledIds.set(requestId, { at: Date.now(), reason, sessionId });
        evictOldest(cancelledIds, MAX_CANCELLED_IDS);
      }
      audit({ event: 'mcp.notification', method, requestId, reason, sessionId, handled: true, result: 'cancelled' });
      return { handled: true, type: 'cancelled', requestId, reason };
    }

    // Client-to-server notifications/tools/list_changed or unknown notifications:
    // accept silently with no JSON-RPC response, record in audit for diagnostics.
    unknownNotifications += 1;
    audit({
      event: 'mcp.notification_unknown',
      method: String(method || '').slice(0, 120),
      sessionId,
      handled: false,
      result: 'ignored'
    });
    return { handled: false, type: 'unknown', method };
  }

  function isCancelled(requestId) {
    if (requestId === undefined || requestId === null) return false;
    return cancelledIds.has(String(requestId));
  }

  function clearCancelled(requestId) {
    if (requestId === undefined || requestId === null) return;
    cancelledIds.delete(String(requestId));
  }

  function getSessionState(sessionId) {
    if (!sessionId) return null;
    return sessions.get(sessionId) || null;
  }

  function snapshot({ sessionId = null } = {}) {
    const sessionState = sessionId ? sessions.get(sessionId) || null : null;
    const sessionStale = Boolean(
      sessionState && sessionState.catalogHash && sessionState.catalogHash !== currentHash
    );
    const verifiedCallable = sessionState?.verifiedCallableTools
      ? [...sessionState.verifiedCallableTools].sort()
      : [];
    const registered = currentTools.map((t) => t.name);
    return {
      mode: dynamic ? 'dynamic' : 'static-immutable',
      listChanged: Boolean(dynamic),
      initialized,
      initializedAt,
      protocolVersion,
      catalogVersion,
      catalogHash: currentHash,
      toolCount: currentTools.length,
      toolNames: registered,
      registeredTools: registered,
      lastChangedAt,
      notificationsEmitted,
      unknownNotifications,
      sessionCatalogHash: sessionState?.catalogHash || null,
      sessionCatalogVersion: sessionState?.catalogVersion || null,
      sessionListedAt: sessionState?.listedAt || null,
      sessionListedTools: sessionState?.listedTools ? [...sessionState.listedTools] : null,
      sessionVerifiedCallableTools: verifiedCallable,
      sessionInventoryStale: sessionStale,
      hostCallableExposure: {
        status: 'UNKNOWN',
        verifiedByHostInvocation: false,
        note: 'Server registration and tools/list delivery do not prove the ChatGPT host exposes or permits invoking these tools. Only an actual host tools/call invocation proves callability.'
      }
    };
  }

  return {
    get listChanged() { return Boolean(dynamic); },
    get version() { return catalogVersion; },
    get hash() { return currentHash; },
    get toolCount() { return currentTools.length; },
    get toolNames() { return new Set(currentNames); },
    getCapabilities,
    getRegisteredTools,
    listTools,
    hasTool,
    recordInitialize,
    recordToolCall,
    updateTools,
    handleNotification,
    isCancelled,
    clearCancelled,
    getSessionState,
    snapshot
  };
}
