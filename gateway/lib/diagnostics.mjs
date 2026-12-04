// Chat_HAND v7 Operational Diagnostics.
//
// Explicitly separates all 12 diagnostic states required to prevent conflating
// broker health, tunnel HTTP 200, registry inventory, session exposure, and
// ChatGPT host catalog freshness:
//   1.  broker_unavailable
//   2.  tunnel_unavailable
//   3.  registry_unavailable
//   4.  registry_stale
//   5.  session_inventory_stale
//   6.  host_catalog_stale
//   7.  host_catalog_unknown
//   8.  notification_forwarding_unavailable
//   9.  approval_blocked
//   10. read_only_confinement_unavailable
//   11. project_isolation_violation
//   12. agent_routing_failure
//
// A healthy broker or HTTP 200 tunnel is NEVER treated as proof that ChatGPT
// holds the latest tool catalog. When host catalog state cannot be directly
// observed, host_catalog_unknown is reported honestly as UNKNOWN.

export const DIAGNOSTIC_STATE_IDS = Object.freeze([
  'broker_unavailable',
  'tunnel_unavailable',
  'registry_unavailable',
  'registry_stale',
  'session_inventory_stale',
  'host_catalog_stale',
  'host_catalog_unknown',
  'notification_forwarding_unavailable',
  'approval_blocked',
  'read_only_confinement_unavailable',
  'project_isolation_violation',
  'agent_routing_failure'
]);

function makeState(id, { active, status, explanation, recoveryAction, evidence = null }) {
  return {
    id,
    active: Boolean(active),
    status, // 'OK' | 'DEGRADED' | 'BLOCKED' | 'UNKNOWN'
    explanation,
    recoveryAction,
    evidence
  };
}

/**
 * Evaluate all 12 operational diagnostic states from live gateway facts.
 */
export function evaluateDiagnostics({
  brokerReady = true,
  tunnel = {},
  catalog = {},
  expectedCatalogHash = null,
  observedHostCatalog = null, // null when unobserved (normal for local stdio MCP server)
  approvalsPending = 0,
  confinement = {},
  isolationViolations = 0,
  lastIsolationViolation = null,
  routing = { ok: true, errors: [] },
  agentRoutingChecks = []
} = {}) {
  const tunnelReady = tunnel.ready === true && tunnel.stale !== true;
  const registryLoaded = Number(catalog.toolCount || 0) > 0 && Boolean(catalog.catalogHash);
  const registryStale = Boolean(
    registryLoaded && expectedCatalogHash && catalog.catalogHash !== expectedCatalogHash
  );
  const sessionStale = Boolean(catalog.sessionInventoryStale);

  // Layer 4 (ChatGPT host catalog) is unobserved unless explicitly provided by
  // an operator/test harness comparing live host state against server tools/list.
  const hostObserved = Boolean(observedHostCatalog && Array.isArray(observedHostCatalog.toolNames));
  let hostStale = false;
  let hostDiff = null;
  if (hostObserved) {
    const serverSet = new Set(catalog.toolNames || []);
    const hostSet = new Set(observedHostCatalog.toolNames || []);
    const missingInHost = [...serverSet].filter((name) => !hostSet.has(name)).sort();
    const extraInHost = [...hostSet].filter((name) => !serverSet.has(name)).sort();
    hostStale = missingInHost.length > 0 || extraInHost.length > 0;
    hostDiff = { missingInHost, extraInHost };
  }

  const notificationForwardingUnavailable = !catalog.listChanged || !tunnelReady;
  const routingFailures = [];
  if (routing && routing.ok === false) {
    routingFailures.push(...(routing.errors || ['MODEL_CONFIG_INVALID']));
  }
  for (const item of agentRoutingChecks || []) {
    if (item && item.routingConsistent === false) {
      routingFailures.push(`${item.agentId}:${item.role}:${item.code || 'ROUTING_MISMATCH'}`);
    }
  }

  const confinementKillSwitched = confinement.enabled === false || confinement.killSwitchActive === true;
  const confinementPartial = confinement.externalAgentReadOnlyConfinementAvailable === false;

  const statesList = [
    makeState('broker_unavailable', {
      active: !brokerReady,
      status: brokerReady ? 'OK' : 'BLOCKED',
      explanation: brokerReady
        ? 'MCP control plane broker process is responsive.'
        : 'MCP control plane broker is not ready or unreachable.',
      recoveryAction: brokerReady ? 'None required.' : 'Check control-plane process stderr/audit logs and restart the local MCP command.'
    }),
    makeState('tunnel_unavailable', {
      active: !tunnelReady,
      status: tunnelReady ? 'OK' : 'DEGRADED',
      explanation: tunnelReady
        ? `Tunnel loopback health probe succeeded (HTTP ${tunnel.httpStatus || 200}, stale=false). Note: tunnel readiness does not prove ChatGPT host catalog freshness.`
        : `Tunnel health probe is not ready (healthFilePresent=${Boolean(tunnel.healthFilePresent)}, ready=${Boolean(tunnel.ready)}, stale=${Boolean(tunnel.stale)}, error=${tunnel.error || 'none'}).`,
      recoveryAction: tunnelReady
        ? 'None required.'
        : 'Inspect tunnel status with scripts/Eims-Tunnel.ps1 -Action Status without changing tunnel identity or credentials.',
      evidence: {
        healthFilePresent: Boolean(tunnel.healthFilePresent),
        ready: Boolean(tunnel.ready),
        stale: Boolean(tunnel.stale),
        httpStatus: tunnel.httpStatus ?? null,
        error: tunnel.error ?? null
      }
    }),
    makeState('registry_unavailable', {
      active: !registryLoaded,
      status: registryLoaded ? 'OK' : 'BLOCKED',
      explanation: registryLoaded
        ? `Server tool registry loaded ${catalog.toolCount} allowlisted tools (version=${catalog.catalogVersion}).`
        : 'Server tool registry is empty or failed to initialize.',
      recoveryAction: registryLoaded ? 'None required.' : 'Verify gateway/control-plane.mjs tool definitions and restart the process.'
    }),
    makeState('registry_stale', {
      active: registryStale,
      status: registryStale ? 'DEGRADED' : 'OK',
      explanation: registryStale
        ? 'Loaded tool registry hash does not match the expected process catalog hash.'
        : 'Server tool registry matches the active process definition.',
      recoveryAction: registryStale
        ? 'Restart the control-plane process cleanly so the registry reloads the current source.'
        : 'None required.',
      evidence: { catalogHash: catalog.catalogHash || null, expectedCatalogHash }
    }),
    makeState('session_inventory_stale', {
      active: sessionStale,
      status: sessionStale ? 'DEGRADED' : 'OK',
      explanation: sessionStale
        ? 'Current session last fetched an older catalog hash than the active server registry.'
        : 'Current session tool inventory matches the active server registry (or has not drifted).',
      recoveryAction: sessionStale
        ? 'Re-issue tools/list or reconnect the MCP session.'
        : 'None required.',
      evidence: {
        sessionCatalogHash: catalog.sessionCatalogHash || null,
        currentCatalogHash: catalog.catalogHash || null
      }
    }),
    makeState('host_catalog_stale', {
      active: hostObserved && hostStale,
      status: !hostObserved ? 'UNKNOWN' : (hostStale ? 'DEGRADED' : 'OK'),
      explanation: !hostObserved
        ? 'Host catalog staleness cannot be proven because ChatGPT host-side cached tools are not observable from the local MCP server.'
        : (hostStale
          ? `Observed host catalog differs from server registry (missing=${hostDiff.missingInHost.length}, extra=${hostDiff.extraInHost.length}).`
          : 'Observed host catalog matches the server tool registry.'),
      recoveryAction: hostObserved && hostStale
        ? 'Use the safe manual Refresh fallback in ChatGPT App settings (do not recreate or uninstall the plugin/app).'
        : 'Compare tools seen in ChatGPT UI against server tools/list before attributing staleness.',
      evidence: hostDiff
    }),
    makeState('host_catalog_unknown', {
      active: !hostObserved,
      status: hostObserved ? 'OK' : 'UNKNOWN',
      explanation: hostObserved
        ? 'Host catalog was explicitly supplied for comparison.'
        : 'ChatGPT host cached tool catalog is not directly observable from the local MCP server. Healthy broker/tunnel (HTTP 200) does not prove ChatGPT has refreshed its catalog.',
      recoveryAction: 'Verify the tool list directly in the ChatGPT UI or run the approved disposable controlled test protocol.'
    }),
    makeState('notification_forwarding_unavailable', {
      active: notificationForwardingUnavailable,
      status: !catalog.listChanged ? 'UNKNOWN' : (tunnelReady ? 'UNKNOWN' : 'DEGRADED'),
      explanation: !catalog.listChanged
        ? 'Server declares capabilities.tools.listChanged=false (immutable static registry); notifications/tools/list_changed are not emitted. New tools require server restart and host refresh/reconnect.'
        : (tunnelReady
          ? 'Server supports notifications/tools/list_changed, but end-to-end delivery through tunnel-client to ChatGPT host is not observable from the server.'
          : 'Tunnel is unavailable, so MCP notifications cannot be forwarded to the host.'),
      recoveryAction: !catalog.listChanged
        ? 'After deploying new tools, restart the server and use host manual Refresh / new connection; do not assume automatic push.'
        : 'Verify tunnel readiness and observe host tools/list re-fetch behavior directly.'
    }),
    makeState('approval_blocked', {
      active: approvalsPending > 0,
      status: approvalsPending > 0 ? 'BLOCKED' : 'OK',
      explanation: approvalsPending > 0
        ? `${approvalsPending} local human approval request(s) are currently pending.`
        : 'No pending local approval requests.',
      recoveryAction: approvalsPending > 0
        ? 'Inspect pending requests locally with: node gateway/approve.mjs --list'
        : 'None required.',
      evidence: { approvalsPending }
    }),
    makeState('read_only_confinement_unavailable', {
      active: confinementKillSwitched || confinementPartial,
      status: confinementKillSwitched ? 'DEGRADED' : 'DEGRADED',
      explanation: confinementKillSwitched
        ? `Confined read-only auto-execution is disabled (${confinement.disabledReason || 'kill_switch'}). External CLI read_only agents also lack OS write confinement on Windows.`
        : 'In-process and fixed-arg read-only workspace tools are enforceably confined; external CLI agent.run (role=read_only) lacks OS write confinement on Windows and remains approval-gated.',
      recoveryAction: confinementKillSwitched
        ? 'Remove auto-approve.kill / unset CHATHAND_CONFINED_READ_ONLY=0 when ready to re-enable confined read-only execution.'
        : 'Use confined workspace.* tools for routine inspection without approval; approve external agent.run read_only launches explicitly.',
      evidence: {
        confinedWorkspaceReadOnly: Boolean(confinement.enabled),
        confinedReadCommandsAuto: Boolean(confinement.autoAllowConfinedReadCommands),
        externalAgentReadOnlyConfinementAvailable: false,
        disabledReason: confinement.disabledReason || null
      }
    }),
    makeState('project_isolation_violation', {
      active: isolationViolations > 0,
      status: isolationViolations > 0 ? 'BLOCKED' : 'OK',
      explanation: isolationViolations > 0
        ? `${isolationViolations} project/path/session isolation violation attempt(s) were denied in this process.`
        : 'No project or session isolation violations recorded in this process.',
      recoveryAction: isolationViolations > 0
        ? 'Review audit log entries for path/project/session denial events and verify caller project binding.'
        : 'None required.',
      evidence: { count: isolationViolations, last: lastIsolationViolation }
    }),
    makeState('agent_routing_failure', {
      active: routingFailures.length > 0,
      status: routingFailures.length > 0 ? 'BLOCKED' : 'OK',
      explanation: routingFailures.length > 0
        ? `Agent model routing validation failed (${routingFailures.join('; ')}).`
        : 'Agent model routing manifest and argv templates are consistent.',
      recoveryAction: routingFailures.length > 0
        ? 'Run scripts/Verify-AgentRouting.ps1 and reconcile gateway/agents.json with gateway/model-routing.json.'
        : 'None required.',
      evidence: { failures: routingFailures }
    })
  ];

  const states = {};
  for (const item of statesList) states[item.id] = item;

  const registeredSet = new Set(catalog.registeredTools || catalog.toolNames || []);
  const sessionListedSet = Array.isArray(catalog.sessionListedTools) ? new Set(catalog.sessionListedTools) : null;
  const sessionVerifiedSet = new Set(catalog.sessionVerifiedCallableTools || []);
  const jobsToolsExposure = {};
  for (const jobTool of ['jobs.list', 'jobs.wait', 'jobs.get_result', 'jobs.ack_result']) {
    jobsToolsExposure[jobTool] = {
      serverRegistered: registeredSet.has(jobTool),
      sessionListed: sessionListedSet ? sessionListedSet.has(jobTool) : null,
      sessionVerifiedCallable: sessionVerifiedSet.has(jobTool),
      hostCallable: hostObserved
        ? (observedHostCatalog.toolNames.includes(jobTool) ? 'LISTED_ON_HOST' : 'MISSING_ON_HOST')
        : 'UNKNOWN'
    };
  }

  return {
    layers: {
      serverReadiness: brokerReady && tunnelReady ? 'READY' : (brokerReady ? 'BROKER_ONLY_TUNNEL_DEGRADED' : 'UNAVAILABLE'),
      registryInventory: registryLoaded ? (registryStale ? 'STALE' : 'READY') : 'UNAVAILABLE',
      sessionExposure: sessionStale ? 'STALE' : (sessionListedSet ? 'LISTED' : 'NOT_LISTED_IN_SESSION'),
      hostCatalogFreshness: hostObserved ? (hostStale ? 'STALE' : 'MATCHES_SERVER') : 'UNKNOWN'
    },
    jobsToolsExposure,
    hostCompatibility: {
      pluginScope: 'USER / PRIVATE (App-bound wrapper; no MCP config or dynamic-tools field in plugin package)',
      dynamicToolsWorkspaceSetting: 'UNKNOWN — OpenAI "Use dynamic tools" is documented for ChatGPT Business/Enterprise/Edu workspace custom MCP connections; eligibility and auto-refetch behavior for a USER-scoped PRIVATE App are not verified without live host testing.',
      listChangedAutoRefetch: 'UNKNOWN',
      manualRefreshFallbackRequired: 'ASSUMED_UNTIL_OBSERVED'
    },
    activeAlerts: statesList.filter((s) => s.active).map((s) => s.id),
    states
  };
}
