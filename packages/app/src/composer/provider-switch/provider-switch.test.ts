import { beforeEach, describe, expect, it } from "vitest";
import { AgentProviderSwitchError } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { mergeProviderPreferences } from "@/create-agent-preferences/preferences";
import { dispatchComposerAgentMessage, type ComposerSendClient } from "@/composer/actions";
import { isPromptInActiveSegment } from "@/components/rewind/use-rewind-capabilities";
import { collapseTurns } from "@/agent-stream/turn-collapse/model";
import {
  processAgentStreamEvent,
  processTimelineResponse,
} from "@/timeline/session-stream-reducers";
import { ReplicaCache } from "@/runtime/replica-cache";
import type { ReplicaRow, ReplicaRowStore } from "@/runtime/replica-cache/row-store";
import { HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  appendSubmittedUserMessage,
  createPendingProviderSwitchItem,
  createUserMessage,
  removeSubmittedUserMessage,
  replaceWithCanonicalStream,
  type ProviderSwitchItem,
  type StreamItem,
  type UserMessageItem,
} from "@/types/stream";
import {
  clearStagedProviderSwitch,
  getFailedStartupSettings,
  captureStagedProviderSwitch,
  settleCommittedProviderSwitch,
  useStagedProviderSwitchStore,
} from "./index";

function createInMemoryRowStore(): ReplicaRowStore {
  const rows = new Map<string, ReplicaRow>();
  const keyOf = (r: { serverId: string; kind: string; id: string }) =>
    `${r.serverId}:${r.kind}:${r.id}`;
  return {
    async open() {},
    async read(serverId, kinds, ids) {
      const kindSet = new Set(kinds);
      const idSet = ids ? new Set(ids) : null;
      return [...rows.values()].filter(
        (r) => r.serverId === serverId && kindSet.has(r.kind) && (!idSet || idSet.has(r.id)),
      );
    },
    async readIndex() {
      const byServer = new Map<
        string,
        Array<{ serverId: string; kind: ReplicaRow["kind"]; id: string; bytes: number }>
      >();
      for (const row of rows.values()) {
        const list = byServer.get(row.serverId) ?? [];
        list.push({
          serverId: row.serverId,
          kind: row.kind,
          id: row.id,
          bytes: Buffer.byteLength(row.payload, "utf8"),
        });
        byServer.set(row.serverId, list);
      }
      return [...byServer.entries()].map(([serverId, list]) => ({ serverId, rows: list }));
    },
    async apply(changes) {
      for (const del of changes.deletes) rows.delete(keyOf(del));
      for (const up of changes.upserts) rows.set(keyOf(up), up);
    },
    async deleteHost(serverId) {
      for (const [k, v] of rows) if (v.serverId === serverId) rows.delete(k);
    },
    async renameHost() {},
    async clear() {
      rows.clear();
    },
  };
}

const TS = "2026-11-25T10:00:00.000Z";

function agentSnapshot(provider: string): AgentSnapshotPayload {
  return {
    id: "agent-1",
    provider,
    cwd: "/repo",
    model: null,
    thinkingOptionId: null,
    createdAt: TS,
    updatedAt: TS,
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
      supportsRewindConversation: true,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
  };
}

describe("app provider switching integration", () => {
  beforeEach(() => {
    useStagedProviderSwitchStore.setState({ stagedByKey: new Map() });
  });

  describe("submitting a staged switch to an idle chat", () => {
    interface HostOptions {
      imperativeProviderSwitch?: boolean;
      queued?: unknown[];
      switchError?: Error;
      sendError?: Error;
      sendResult?: unknown;
    }

    /** Records what the host, the timeline and the staged draft each see, in order. */
    async function submitStagedSwitch({
      imperativeProviderSwitch = true,
      queued = [],
      switchError,
      sendError,
      sendResult,
    }: HostOptions) {
      const events: unknown[] = [];
      const staged = stageCodex();
      const target = { agent: agentSnapshot("codex") };
      const client: ComposerSendClient = {
        isRelayed: false,
        uploadFile: async () => ({ requestId: "upload", file: null, error: null }),
        getLastServerInfoMessage: () => ({ features: { imperativeProviderSwitch } }),
        listAgentQueue: async () => ({ items: queued }),
        switchAgentProvider: async (_agentId, options) => {
          events.push(["switch", options]);
          if (switchError) throw switchError;
          return target;
        },
        switchAgentProviderAndSendLegacy: async (_agentId, options) => {
          events.push(["switch and send", options]);
          if (switchError) throw switchError;
          return target;
        },
        sendAgentMessage: async (_agentId, text, options) => {
          events.push(["send", { text, ...options }]);
          if (sendError) throw sendError;
          return sendResult;
        },
      };
      let begun: ProviderSwitchItem | undefined;
      const error = await dispatchComposerAgentMessage({
        client,
        agentId: "agent-1",
        text: "Continue with Codex",
        attachments: [],
        submission: {
          begin: (_agentId, _message, options) => {
            begun = options?.providerSwitch;
          },
          accept: () => events.push(["accept"]),
          reject: () => {
            events.push(["reject"]);
            return "rejected";
          },
        },
        activeTurnBehavior: "interrupt",
        currentProvider: "claude",
        currentModel: "sonnet",
        stagedProviderSwitch: staged,
        onProviderSwitchCommitted: (agent) => {
          events.push(["committed", agent?.provider]);
        },
        onProviderSwitchQueued: () => {
          events.push(["queued"]);
        },
      }).then(
        () => null,
        (reason: unknown) => reason,
      );
      return { events, error, staged, begun };
    }

    function stageCodex() {
      const preferences = mergeProviderPreferences({
        preferences: {
          providerPreferences: {
            codex: { options: { sandbox_mode: "read-only", plan_mode: true } },
          },
        },
        provider: "codex",
        updates: { options: { sandbox_mode: null } },
      });
      const options = useStagedProviderSwitchStore.getState().stage("srv", "agent-1", {
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "high",
        modeId: "full-access",
        remembered: preferences.providerPreferences?.codex?.options ?? {},
      });
      options.applyResolved({
        provider: "codex",
        requestKey: "codex",
        controls: [{ type: "toggle", key: "plan_mode", label: "Plan" }],
        options: {},
      });
      return captureStagedProviderSwitch("srv", "agent-1")!.snapshot;
    }

    const sent = {
      text: "Continue with Codex",
      messageId: expect.any(String),
      attachments: [],
    };

    it("switches, settles the switch, then sends", async () => {
      const { events, error, staged, begun } = await submitStagedSwitch({});

      expect(error).toBeNull();
      expect(staged).toEqual({
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "high",
        modeId: "full-access",
        providerOptions: { plan_mode: true },
      });
      expect(events).toEqual([
        ["switch", staged],
        ["committed", "codex"],
        ["send", { ...sent, activeTurnBehavior: "interrupt" }],
        ["accept"],
      ]);
      expect(begun).toMatchObject({
        kind: "provider_switch",
        fromProvider: "claude",
        toProvider: "codex",
        fromModel: "sonnet",
        toModel: "gpt-5.4",
      });
    });

    it("keeps the switch staged when the host refuses it", async () => {
      const switchError = new Error("Codex CLI unavailable");
      const { events, error, staged } = await submitStagedSwitch({ switchError });

      expect(error).toBe(switchError);
      expect(events).toEqual([["switch", staged], ["reject"]]);
    });

    it("leaves the chat on the new provider when only the send fails", async () => {
      const sendError = new Error("Rate limited");
      const { events, error } = await submitStagedSwitch({ sendError });

      expect(error).toBe(sendError);
      expect(events).toEqual([
        ["switch", expect.anything()],
        ["committed", "codex"],
        ["send", expect.anything()],
        ["reject"],
      ]);
    });

    it("goes behind messages already waiting in the queue", async () => {
      const { events, error, staged } = await submitStagedSwitch({
        queued: [{ id: "earlier" }],
        sendResult: { deliveryStatus: "queued" },
      });

      expect(error).toBeNull();
      expect(events).toEqual([
        ["send", { ...sent, activeTurnBehavior: "queue", providerSwitch: staged }],
        ["queued"],
        ["reject"],
      ]);
    });

    it("switches and sends in one request on an older host", async () => {
      const { events, error, staged } = await submitStagedSwitch({
        imperativeProviderSwitch: false,
      });

      expect(error).toBeNull();
      expect(events).toEqual([
        ["switch and send", { ...staged, ...sent }],
        ["committed", "codex"],
        ["accept"],
      ]);
    });

    it("adopts the switched agent when an older host switches but cannot start the turn", async () => {
      const switchError = new AgentProviderSwitchError("Rate limited", agentSnapshot("codex"));
      const { events, error } = await submitStagedSwitch({
        imperativeProviderSwitch: false,
        switchError,
      });

      expect(error).toBe(switchError);
      expect(events).toEqual([
        ["switch and send", expect.anything()],
        ["reject"],
        ["committed", "codex"],
      ]);
    });
  });

  it("advances activeSegmentStartSeq immediately on live provider_switch events and scopes rewind eligibility", () => {
    const preSwitchPrompt: UserMessageItem = {
      kind: "user_message",
      id: "u1",
      messageId: "u1",
      text: "Claude prompt",
      timestamp: new Date(TS),
      timelineCursor: { epoch: "ep-1", seq: 1, anchorSeq: 1 },
    };

    const liveResult = processAgentStreamEvent({
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "provider_switch",
          fromProvider: "claude",
          toProvider: "codex",
          fromModel: "sonnet",
          toModel: "gpt-5.4",
          fromSessionId: "s1",
          toSessionId: null,
          context: { includedItems: 2, truncated: false, charCount: 100, budgetChars: 100_000 },
        },
      },
      seq: 3,
      epoch: "ep-1",
      currentTail: [preSwitchPrompt],
      currentHead: [],
      currentCursor: { epoch: "ep-1", startSeq: 1, endSeq: 2 },
      hasAuthoritativeBaseline: true,
      timestamp: new Date(TS),
    });

    expect(liveResult.cursor?.activeSegmentStartSeq).toBe(3);
    expect(liveResult.tail.some((item) => item.kind === "provider_switch")).toBe(true);

    // Pre-switch prompt (anchor 1 <= 3) is NOT rewindable; post-switch prompt (anchor 4 > 3) IS!
    expect(
      isPromptInActiveSegment(
        preSwitchPrompt.timelineCursor,
        liveResult.cursor?.activeSegmentStartSeq,
      ),
    ).toBe(false);
    expect(
      isPromptInActiveSegment({ seq: 4, anchorSeq: 4 }, liveResult.cursor?.activeSegmentStartSeq),
    ).toBe(true);

    // Timeline page response also propagates activeSegmentStartSeq
    const pageResult = processTimelineResponse({
      payload: {
        agentId: "agent-1",
        direction: "tail",
        projection: "projected",
        reset: true,
        epoch: "ep-1",
        window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
        startCursor: { seq: 1 },
        endCursor: { seq: 4 },
        hasNewer: false,
        hasOlder: false,
        activeSegmentStartSeq: 3,
        entries: [
          {
            seqStart: 1,
            seqEnd: 1,
            provider: "claude",
            timestamp: TS,
            item: { type: "user_message", text: "Claude prompt", messageId: "u1" },
          },
          {
            seqStart: 3,
            seqEnd: 3,
            provider: "codex",
            timestamp: TS,
            item: {
              type: "provider_switch",
              fromProvider: "claude",
              toProvider: "codex",
              context: { includedItems: 1, truncated: false, charCount: 50, budgetChars: 100_000 },
            },
          },
        ],
        error: null,
      },
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
      isInitializing: true,
      hasActiveInitDeferred: false,
      initRequestDirection: "tail",
      sendingClientMessageIds: [],
    });

    expect(pageResult.cursor?.activeSegmentStartSeq).toBe(3);
  });

  it("persists provider_switch items and activeSegmentStartSeq in ReplicaCache and keeps markers visible when turns collapse", async () => {
    const rowStore = createInMemoryRowStore();
    const cache = new ReplicaCache(rowStore);
    cache.setHosts(["srv-1"]);
    const switchItem: ProviderSwitchItem = {
      kind: "provider_switch",
      id: "provider_switch:ep-1:3",
      timestamp: new Date(TS),
      timelineCursor: { epoch: "ep-1", seq: 3, anchorSeq: 3 },
      fromProvider: "claude",
      toProvider: "codex",
      fromModel: "sonnet",
      toModel: "gpt-5.4",
      fromSessionId: "s1",
      toSessionId: null,
      context: {
        includedItems: 2,
        truncated: true,
        charCount: 150,
        budgetChars: 100_000,
        omittedReasons: ["tail_window_limit"],
      },
    };
    const items: StreamItem[] = [
      {
        kind: "user_message",
        id: "u1",
        messageId: "u1",
        text: "Hello",
        timestamp: new Date(TS),
        timelineCursor: { epoch: "ep-1", seq: 1, anchorSeq: 1 },
      },
      switchItem,
    ];

    cache.commitTimeline("srv-1", "agent-1", {
      agentId: "agent-1",
      items,
      range: { epoch: "ep-1", startSeq: 1, endSeq: 3, activeSegmentStartSeq: 3 },
      hasOlder: false,
    });
    await cache.flush();

    const restored = await cache.readTimeline("srv-1", "agent-1");
    expect(restored?.range?.activeSegmentStartSeq).toBe(3);
    expect(restored?.items.find((i) => i.kind === "provider_switch")).toMatchObject({
      kind: "provider_switch",
      fromProvider: "claude",
      toProvider: "codex",
      context: { truncated: true, omittedReasons: ["tail_window_limit"] },
    });

    // Turn collapse keeps provider_switch visible
    const collapsed = collapseTurns({
      tail: [
        items[0]!,
        {
          kind: "tool_call",
          id: "tc1",
          timestamp: new Date(TS),
          payload: {
            source: "agent",
            data: {
              provider: "claude",
              callId: "c1",
              name: "read",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: "a.ts" },
            },
          },
        },
        switchItem,
        {
          kind: "assistant_message",
          id: "a1",
          text: "Done",
          timestamp: new Date(TS),
        },
      ],
      isLatestTurnOpen: false,
      expandedHostIds: new Set(),
      unfoldedCallIds: new Set(),
      getGroupedCalls: () => undefined,
      previousSummaryRowsByHostId: new Map(),
    });
    expect(collapsed.tail.some((item) => item.kind === "provider_switch")).toBe(true);
  });

  const target = {
    provider: "codex",
    model: "gpt-5.3",
    thinkingOptionId: "low",
    modeId: "auto",
    providerOptions: { plan_mode: false },
  };

  it("forwards target provider setting edits made during switch startup to the live agent", async () => {
    const serverId = "srv-startup-edits";
    const applied: unknown[] = [];
    const record =
      (setting: string) => async (_agentId: string, value: unknown, opts?: unknown) => {
        applied.push({ setting, value, opts });
      };
    const options = useStagedProviderSwitchStore.getState().stage(serverId, "agent-1", target);
    const sentDraft = captureStagedProviderSwitch(serverId, "agent-1")!;
    useStagedProviderSwitchStore.getState().patch(serverId, "agent-1", {
      model: "gpt-5.4",
      modeId: "full-auto",
      thinkingOptionId: "high",
    });
    options.setOption("plan_mode", true);

    const settled = await settleCommittedProviderSwitch({
      serverId,
      agentId: "agent-1",
      sentDraft,
      committedProvider: "codex",
      client: {
        setAgentModel: record("model"),
        setAgentMode: record("mode"),
        setAgentThinkingOption: record("thinking"),
        setAgentOptions: record("options"),
      },
    });

    const opts = { expectedProvider: "codex" };
    expect(settled).toEqual({ applied: true });
    expect(applied).toEqual([
      { setting: "model", value: "gpt-5.4", opts },
      { setting: "mode", value: "full-auto", opts },
      { setting: "thinking", value: "high", opts },
      { setting: "options", value: { plan_mode: true }, opts },
    ]);
    expect(captureStagedProviderSwitch(serverId, "agent-1")).toBeNull();
  });

  it("forwards a reset made during startup as a live patch only", async () => {
    const store = useStagedProviderSwitchStore.getState();
    const options = store.stage("srv", "agent-1", target);
    const sentDraft = captureStagedProviderSwitch("srv", "agent-1")!;
    options.setOption("plan_mode", null);
    expect(captureStagedProviderSwitch("srv", "agent-1")?.snapshot.providerOptions).toEqual({});

    const patches: unknown[] = [];
    await settleCommittedProviderSwitch({
      serverId: "srv",
      agentId: "agent-1",
      sentDraft,
      client: { setAgentOptions: async (_, patch) => patches.push(patch) },
    });
    expect(patches).toEqual([{ plan_mode: null }]);
  });

  it("keeps rejected startup settings until the user retries or dismisses them", async () => {
    const serverId = "srv-rejected-startup-edits";
    const configs: unknown[] = [];
    let rejection: Error | null = new Error("Plan mode rejected by provider");
    const client = {
      applyAgentConfig: async (_agentId: string, config: unknown, opts?: unknown) => {
        configs.push({ config, opts });
        if (rejection) throw rejection;
        return null;
      },
    } as unknown as DaemonClient;
    const runtime = new HostRuntimeStore({
      deps: {
        createClient: () => client,
        connectToDaemon: async () => ({ client, serverId, hostname: null }),
        getClientId: async () => "cid_rejected_startup_edits",
      },
    });
    useSessionStore.getState().initializeSession(serverId, client, 1);
    const rejectEdit = async () => {
      const options = useStagedProviderSwitchStore.getState().stage(serverId, "agent-1", target);
      const sentDraft = captureStagedProviderSwitch(serverId, "agent-1")!;
      options.setOption("plan_mode", true);
      return await settleCommittedProviderSwitch({
        serverId,
        agentId: "agent-1",
        sentDraft,
        committedProvider: "codex",
        client,
      });
    };

    expect(await rejectEdit()).toEqual({
      applied: false,
      errorMessage: "Plan mode rejected by provider",
    });
    // The model picker clears the staged draft on a live change. The failure stays.
    clearStagedProviderSwitch(serverId, "agent-1");
    expect(getFailedStartupSettings(serverId, "agent-1")?.bundle).toEqual({
      options: { plan_mode: true },
    });

    rejection = null;
    expect(await runtime.recoverFailedStartupSettings(serverId, "agent-1", "retry")).toBe(true);
    expect(configs).toEqual(
      Array(2).fill({
        config: { options: { plan_mode: true } },
        opts: { expectedProvider: "codex" },
      }),
    );
    expect(getFailedStartupSettings(serverId, "agent-1")).toBeNull();

    rejection = new Error("Disconnected");
    await rejectEdit();
    expect(await runtime.recoverFailedStartupSettings(serverId, "agent-1", "discard")).toBe(true);
    expect(getFailedStartupSettings(serverId, "agent-1")).toBeNull();
    expect(configs).toHaveLength(3);

    useSessionStore.getState().clearSession(serverId);
  });

  it("places optimistic switch marker above submitted message, upgrades in place on commit, and handles failure and cache cleanly", async () => {
    const preSwitchPrompt: UserMessageItem = {
      kind: "user_message",
      id: "u1",
      messageId: "u1",
      text: "First prompt",
      timestamp: new Date(TS),
      timelineCursor: { epoch: "ep-1", seq: 1, anchorSeq: 1 },
    };
    const submittedMsg = createUserMessage({
      clientMessageId: "cm-switch-1",
      text: "Switched prompt",
      timestamp: new Date(TS),
    });
    const pendingMarker = createPendingProviderSwitchItem({
      clientMessageId: "cm-switch-1",
      fromProvider: "claude",
      toProvider: "codex",
      fromModel: "sonnet",
      toModel: "gpt-5.4",
      timestamp: new Date(TS),
    });

    // 1. Atomic optimistic insert puts marker ABOVE the submitted user message.
    const submitted = appendSubmittedUserMessage({
      tail: [preSwitchPrompt],
      head: [],
      message: submittedMsg,
      providerSwitch: pendingMarker,
    });
    expect(submitted.tail.map((item) => item.kind)).toEqual([
      "user_message",
      "provider_switch",
      "user_message",
    ]);
    expect(submitted.tail[1]?.id).toBe(pendingMarker.id);

    // 2. ReplicaCache skips pending provider_switch markers (no context yet).
    const rowStore = createInMemoryRowStore();
    const cache = new ReplicaCache(rowStore);
    cache.setHosts(["srv-pending"]);
    cache.commitTimeline("srv-pending", "agent-1", {
      agentId: "agent-1",
      items: submitted.tail,
      range: { epoch: "ep-1", startSeq: 1, endSeq: 1 },
      hasOlder: false,
    });
    await cache.flush();
    const cachedPending = await cache.readTimeline("srv-pending", "agent-1");
    expect(cachedPending?.items.some((item) => item.kind === "provider_switch")).toBe(false);

    // 3. Canonical refresh while switch is still pending preserves [pendingMarker, submittedMsg].
    const refreshed = replaceWithCanonicalStream({
      previousTail: submitted.tail,
      previousHead: [],
      canonical: [preSwitchPrompt],
      sendingClientMessageIds: ["cm-switch-1"],
      preserveContinuity: true,
      canonicalCoverage: { epoch: "ep-1", endSeq: 1 },
    });
    expect(refreshed.tail.map((item) => item.kind)).toEqual([
      "user_message",
      "provider_switch",
      "user_message",
    ]);
    expect(refreshed.tail[1]?.id).toBe(pendingMarker.id);

    // 4. Authoritative provider_switch upgrades the pending marker IN PLACE keeping its exact id and order.
    const committedSwitch = processAgentStreamEvent({
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "provider_switch",
          fromProvider: "claude",
          toProvider: "codex",
          fromModel: "sonnet",
          toModel: "gpt-5.4",
          fromSessionId: "s1",
          toSessionId: "s2",
          context: { includedItems: 1, truncated: false, charCount: 42, budgetChars: 100_000 },
        },
      },
      seq: 2,
      epoch: "ep-1",
      currentTail: submitted.tail,
      currentHead: [],
      currentCursor: { epoch: "ep-1", startSeq: 1, endSeq: 1 },
      hasAuthoritativeBaseline: true,
      timestamp: new Date(TS),
    });
    expect(committedSwitch.tail.map((item) => item.kind)).toEqual([
      "user_message",
      "provider_switch",
      "user_message",
    ]);
    const upgradedMarker = committedSwitch.tail[1] as ProviderSwitchItem;
    expect(upgradedMarker.id).toBe(pendingMarker.id);
    expect(upgradedMarker.pendingClientMessageId).toBeUndefined();
    expect(upgradedMarker.timelineCursor).toEqual({ epoch: "ep-1", seq: 2, anchorSeq: 2 });
    expect(upgradedMarker.context?.includedItems).toBe(1);

    // 5. Canonical user_message reconciles in place after the upgraded marker without reordering.
    const committedPrompt = processAgentStreamEvent({
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "user_message",
          text: "Switched prompt",
          messageId: "cm-switch-1",
        },
      },
      seq: 3,
      epoch: "ep-1",
      currentTail: committedSwitch.tail,
      currentHead: [],
      currentCursor: committedSwitch.cursor ?? undefined,
      hasAuthoritativeBaseline: true,
      timestamp: new Date(TS),
    });
    expect(committedPrompt.tail.map((item) => item.kind)).toEqual([
      "user_message",
      "provider_switch",
      "user_message",
    ]);
    expect(committedPrompt.tail[1]?.id).toBe(pendingMarker.id);

    // 6. Pre-commit rejection removes BOTH pending marker and optimistic user message.
    const preCommitRemoved = removeSubmittedUserMessage({
      tail: submitted.tail,
      head: [],
      clientMessageId: "cm-switch-1",
    });
    expect(preCommitRemoved.tail.map((item) => item.id)).toEqual(["u1"]);

    // 7. Post-commit rejection removes only the optimistic user message and preserves the committed marker.
    const postCommitRemoved = removeSubmittedUserMessage({
      tail: committedSwitch.tail,
      head: [],
      clientMessageId: "cm-switch-1",
    });
    expect(postCommitRemoved.tail.map((item) => item.kind)).toEqual([
      "user_message",
      "provider_switch",
    ]);

    // 8. Defense in depth: arriving provider_switch without an optimistic marker inserts BEFORE trailing local user_message.
    const withoutPending = appendSubmittedUserMessage({
      tail: [preSwitchPrompt],
      head: [],
      message: submittedMsg,
    });
    const insertedBeforeLocal = processAgentStreamEvent({
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "provider_switch",
          fromProvider: "claude",
          toProvider: "codex",
          context: { includedItems: 1, truncated: false, charCount: 42, budgetChars: 100_000 },
        },
      },
      seq: 2,
      epoch: "ep-1",
      currentTail: withoutPending.tail,
      currentHead: [],
      currentCursor: { epoch: "ep-1", startSeq: 1, endSeq: 1 },
      hasAuthoritativeBaseline: true,
      timestamp: new Date(TS),
    });
    expect(insertedBeforeLocal.tail.map((item) => item.kind)).toEqual([
      "user_message",
      "provider_switch",
      "user_message",
    ]);
  });
});
