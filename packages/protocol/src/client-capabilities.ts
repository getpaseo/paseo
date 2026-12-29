export const CLIENT_CAPS = {
  terminalChunkedReplay: "terminal_chunked_replay",
  binaryChunkingV1: "binary_chunking_v1",
  // COMPAT(frameCodecs): added in v0.20.0, keep negotiation for codec evolvability; remove
  // uncompressed-only peer assumptions only after client/daemon floor >= v0.20.0 (2027-06-05).
  frameCodecs: "frame_codecs",
  helloRejection: "hello_rejection",
  // COMPAT(evolvableHelloRejection): added in v0.20.0, remove after 2027-06-03 once client floor >= v0.20.0.
  // Clients advertising this accept open hello.rejected reason/accepts/message payloads; older
  // hello_rejection-only clients require legacy reasons, accepts restricted to ["password"] | [], and no message.
  evolvableHelloRejection: "evolvable_hello_rejection",
  // COMPAT(ownedSubscriptions): added in v0.8.0, remove legacy ownership after 2027-03-09.
  ownedSubscriptions: "owned_subscriptions",
  // Clients outside the Paseo app version series can explicitly accept provider IDs.
  // COMPAT(explicitEventSubscriptions): added in v0.8.0, remove legacy broadcasts after 2027-03-08.
  explicitEventSubscriptions: "explicit_event_subscriptions",
  allProviders: "all_providers",
  // COMPAT(selectiveAgentTimeline): added in v0.1.106. Capable clients receive
  // agent streams only for their explicit viewed set. Remove after 2027-01-12
  // once the supported client floor is >= v0.1.106.
  selectiveAgentTimeline: "selective_agent_timeline",
  reasoningMergeEnum: "reasoning_merge_enum",
  // COMPAT(customModeIcons): added in v0.1.84. Old clients pin AgentModeIcon to
  // a closed enum and crash rendering unknown values; daemon downgrades icons
  // outside the legacy set to "ShieldCheck" when this cap is absent. Drop the
  // gate when floor >= v0.1.84.
  customModeIcons: "custom_mode_icons",
  // COMPAT(terminalReflowableSnapshot): added in v0.1.88. The daemon attaches
  // per-row soft-wrap flags (gridWrapped/scrollbackWrapped) to terminal snapshots
  // only when the client advertises this, so restored content can reflow on resize.
  // Old clients use a strict TerminalState schema and would reject the extra fields.
  // Drop the gate (always send the flags) when floor >= v0.1.88.
  terminalReflowableSnapshot: "terminal_reflowable_snapshot",
  // COMPAT(providerSubagents): added in v0.1.107. The daemon emits provider-owned
  // child descriptors and timelines only to clients that understand the new messages.
  providerSubagents: "provider_subagents",
  // COMPAT(providerSubagentArchive): added in v0.23.0, remove after 2027-06-16 once client floor >= v0.23.0.
  // Capable clients accept archivedAt on upserts; legacy clients receive remove when a provider child is archived.
  providerSubagentArchive: "provider_subagent_archive",
  // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove gates after 2027-03-14; retain wire capability.
  projectedSubagentTimeline: "projected_subagent_timeline",
  // COMPAT(projectUpdates): added in v0.1.109, remove gate after 2027-01-15.
  projectUpdates: "project_updates",
  // COMPAT(compactProviderSnapshots): added in v0.2.X. Capable clients receive
  // provider catalogs with shared thinking sets and may revalidate by content hash.
  // Remove the legacy snapshot encoding after 2027-02-04.
  compactProviderSnapshots: "compact_provider_snapshots",
  providerSnapshotReferences: "provider_snapshot_references",
  // COMPAT(timelineReplacementInvalidation): added in v0.5.0, remove legacy
  // reconstructed timeline replay after 2027-02-21 once the client floor supports invalidation.
  timelineReplacementInvalidation: "timeline_replacement_invalidation",
  // COMPAT(timelineRewindOperations): added in v0.18.0, remove after 2027-05-25 once the client
  // floor applies rewinds. Clients without it see a rewound history under a derived epoch.
  timelineRewindOperations: "timeline_rewind_operations",
  // COMPAT(boundedTimelinePages): added in v0.23.0, remove after 2027-06-27 once client floor >= v0.23.0.
  // Capable clients page through turns and tool calls that span timeline pages. Clients without it
  // get pages with no row or byte budget, where `limit: 0` returns every row and turns stay whole.
  boundedTimelinePages: "bounded_timeline_pages",
  // COMPAT(timelineNotifications): added in v0.7.2. The daemon omits notification
  // timeline items for older clients whose strict timeline union rejects them.
  // Remove after 2027-03-03 once the supported client floor is >= v0.7.2.
  timelineNotifications: "timeline_notifications",
  // COMPAT(pluginTimelineItems): added in v0.8.0, remove after 2027-03-07 once client floor >= v0.8.0.
  pluginTimelineItems: "plugin_timeline_items",
  // COMPAT(timelineProviderSwitches): added in v0.18.0, remove after 2027-05-25 once client floor >= v0.18.0.
  // The daemon omits provider_switch timeline items for older clients whose strict union rejects them.
  timelineProviderSwitches: "timeline_provider_switches",
  workspaceSetupObservation: "workspace_setup_observation",
  // COMPAT(pluginBinaryPayloads): added in v0.15.0, remove after 2027-05-02 once client floor >= v0.15.0.
  // The daemon sends plugin RPC outputs as binary opcode 0x21 only to clients that decode it.
  pluginBinaryPayloads: "plugin_binary_payloads",
  // COMPAT(workspaceSetupBlocked): added in v0.8.0, remove after 2027-03-07 once client floor >= v0.8.0.
  workspaceSetupBlocked: "workspace_setup_blocked",
  // COMPAT(backgroundAgents): added in v0.15.0, remove after 2027-05-03 once client floor >= v0.15.0.
  // Sources without it never receive agent-level background agents in inclusive lists or
  // update subscriptions, because older apps auto-open a tab for every replicated root agent.
  backgroundAgents: "background_agents",
  browserHost: "browser_host",
  // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove after 2027-05-22 once client floor >= v0.17.2.
  // An agent sender's steer means wait-for-turn-end from clients without it, because older
  // CLIs and connected hosts send an explicit steer for every default agent send.
  agentActiveTurnBehaviors: "agent_active_turn_behaviors",
  // COMPAT(workspaceWaitingStatus): added in v0.21.0, remove after 2027-06-06 once client floor >= v0.21.0.
  // Older clients validate workspace `status` against a closed enum and drop a workspace carrying
  // "waiting"; the daemon sends them "running", which is what they showed for this state before.
  workspaceWaitingStatus: "workspace_waiting_status",
  // COMPAT(projectlessWorkspaces): added in v0.22.0, remove after 2027-06-10 once client floor >= v0.22.0.
  // Older clients require non-null project fields on workspace/archive/agent-directory payloads;
  // the daemon omits projectless workspaces (and their agents) unless the client advertises this.
  projectlessWorkspaces: "projectless_workspaces",
  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once client floor >= v0.22.0.
  // Clients advertising this handle a blocked archive (archivedAt null plus warnings) and re-send with force.
  // Clients without it keep the previous behavior: built-in checks are skipped and non-forced disposal refuses
  // to destroy dirty state (reporting directoryLeftBehind).
  workspaceArchiveWarnings: "workspace_archive_warnings",
  // COMPAT(timelineCompactionCancelled): added in v0.23.0, remove after 2027-06-30 once
  // client floor >= v0.23.0. Older clients validate compaction `status` as loading|completed
  // and drop a cancelled outcome; the daemon sends them the pre-change completed outcome.
  timelineCompactionCancelled: "timeline_compaction_cancelled",
  deviceAuth: "device_auth",
  // The device saves the host password and sends it on every connection, so it needs no saved
  // sign-in from a password.
  keepsHostPassword: "keeps_host_password",
} as const;

export type ClientCapability = (typeof CLIENT_CAPS)[keyof typeof CLIENT_CAPS];
