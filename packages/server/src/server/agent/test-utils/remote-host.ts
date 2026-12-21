import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { createHostObservationResolver, createToolHosts } from "../host-operations/index.js";
import { projectTestStoredAgent } from "./agent-projector.js";

const AGENT_ID = "ag_remote_1";
const SERVER_ID = "srv_remote";
const provider = "codex";
type HostStatus = "online" | "offline" | "connecting";

/** A connected host with one agent, speaking the wire protocol in the order a daemon emits it. */
export function createRemoteHost(options: { legacy?: boolean } = {}) {
  let clock = Date.parse("2026-12-14T10:00:00.000Z");
  let link: { reply(message: object): void; drop(): void } | null = null;
  let hostStatus: HostStatus | "removed" = "online";
  let directoryReads = 0;
  let openings = 0;
  let promptQueued = false;
  let directoryFails = false;
  /** `prepare` builds the response, and returns the function that sends it. */
  const held = new Map<string, (prepare: () => () => void) => void>();
  const rows: Array<{ turnId: string; item: { type: string; text: string } }> = [];
  const at = new Date(clock).toISOString();
  const stored = { id: AGENT_ID, cwd: "/tmp", provider, labels: {}, createdAt: at, updatedAt: at };
  let agent: AgentSnapshotPayload = {
    ...projectTestStoredAgent({ ...stored, lastStatus: "idle" }),
    lastSettledTurnId: options.legacy ? undefined : null,
  };

  const responses: Record<
    string,
    (msg: Record<string, unknown>) => { type: string; payload: object }
  > = {
    "agent.timeline.set_subscription.request": ({ agentIds }) => ({
      type: "agent.timeline.set_subscription.response",
      payload: { subscriptionId: "timeline", agentIds },
    }),
    fetch_agents_request: ({ type }) => {
      if (directoryFails) {
        directoryFails = false;
        return { type: "rpc_error", payload: { requestType: type, error: "Directory failed" } };
      }
      const pageInfo = { nextCursor: null, prevCursor: null, hasMore: false };
      const payload = { subscriptionId: "agents", entries: [], pageInfo };
      return { type: "fetch_agents_response", payload };
    },
    fetch_agent_request: () => ({
      type: "fetch_agent_response",
      payload: { agent, project: null, error: null },
    }),
    wait_for_finish_request: () => {
      const busy = promptQueued || agent.status === "running";
      const status = busy ? "timeout" : "idle";
      const payload = { status, final: agent, error: null, lastMessage: null };
      return { type: "wait_for_finish_response", payload };
    },
    fetch_agent_timeline_request: () => {
      const cursor = { epoch: "epoch", seq: 1 };
      const flags = { reset: false, staleCursor: false, gap: false, error: null };
      const range = { startCursor: cursor, endCursor: cursor, hasOlder: false, hasNewer: false };
      const view = { direction: "tail", projection: "projected", epoch: "epoch" };
      const window = { minSeq: 1, maxSeq: rows.length, nextSeq: rows.length + 1 };
      const row = { provider, timestamp: agent.updatedAt, sourceSeqRanges: [], collapsed: [] };
      const entries = rows.map((entry, index) => {
        return { ...row, ...entry, seqStart: index + 1, seqEnd: index + 1 };
      });
      const payload = { agentId: AGENT_ID, agent, ...view, ...flags, window, ...range, entries };
      return { type: "fetch_agent_timeline_response", payload };
    },
    "subscription.release.request": ({ subscriptionId }) => ({
      type: "subscription.release.response",
      payload: { subscriptionId },
    }),
  };

  const hosts = createToolHosts(
    {
      async list() {
        directoryReads += 1;
        const self = { serverId: "origin", label: "Origin" };
        if (hostStatus === "removed") return { self, hosts: [] };
        const source = { id: "manual", key: "remote" };
        const ids = { registrationId: "remote", serverId: SERVER_ID, label: null, source };
        const details = { metadata: {}, enabled: true, targetDescription: "Remote" };
        const connection = { lastOnlineAt: null, nextRetryAt: null, error: null };
        return { self, hosts: [{ ...ids, ...details, ...connection, status: hostStatus }] };
      },
      openRoute: async ({ frame, ended }) => {
        if (hostStatus !== "online") throw new Error("Host is offline");
        let closed = false;
        const reply = (message: object) => {
          if (!closed) void frame(JSON.stringify({ type: "session", message }));
        };
        const drop = () => {
          closed = true;
          ended("host_offline", "Host disconnected");
        };
        link = { reply, drop };
        return {
          send(data: string | Uint8Array) {
            const text = typeof data === "string" ? data : new TextDecoder().decode(data);
            const { type, message } = JSON.parse(text);
            if (type === "hello") {
              const features = { ownedSubscriptions: true, backgroundWorkspaces: true };
              const payload = { status: "server_info", serverId: SERVER_ID, features };
              reply({ type: "status", payload: { ...payload, hostname: null, version: null } });
              return;
            }
            const respond = responses[message?.type];
            if (!respond) return;
            const prepare = () => {
              const response = respond(message);
              const payload = { requestId: message.requestId, ...response.payload };
              return () => {
                reply({ type: response.type, payload });
                // An observation makes this request last. Everything sent after it is live.
                const last = options.legacy ? "wait_for_finish_request" : "fetch_agent_request";
                if (message.type === last) openings += 1;
              };
            };
            const hold = held.get(message.type) ?? ((answer) => answer()());
            hold(prepare);
          },
          close() {
            closed = true;
          },
        };
      },
    },
    [],
  );

  const remote = {
    agentId: AGENT_ID,
    serverId: SERVER_ID,
    /** Resolves observations as the origin host does. Nothing here observes a local agent. */
    resolver: createHostObservationResolver({
      serverId: "origin",
      hosts: () => hosts,
      local: {
        async observe() {
          throw new Error("Unexpected local observation");
        },
      },
    }),
    snapshot: () => agent,
    /** How many observations have been sent everything they open with. */
    openings: () => openings,
    /** Answers these requests at `release`, or with `stale`, as they stood when they arrived. */
    hold(types: string[], { stale = false } = {}) {
      const answers: Array<() => void> = [];
      const requested = Promise.withResolvers<void>();
      for (const type of types) {
        held.set(type, (prepare) => {
          answers.push(stale ? prepare() : () => prepare()());
          requested.resolve();
        });
      }
      return {
        /** Resolves when the first of these requests arrives. */
        requested: requested.promise,
        count: () => answers.length,
        release() {
          for (const type of types) held.delete(type);
          for (const answer of answers) answer();
        },
      };
    },
    failDirectoryOnce: () => (directoryFails = true),
    queuePrompt: () => (promptQueued = true),
    /** A state change: the daemon projects it into one `agent_update`. */
    update(patch: Partial<AgentSnapshotPayload>) {
      clock += 1000;
      agent = { ...agent, updatedAt: new Date(clock).toISOString(), ...patch };
      if (options.legacy) agent.lastSettledTurnId = undefined;
      link?.reply({ type: "agent_update", payload: { kind: "upsert", agent, project: null } });
    },
    stream(event: AgentStreamEvent) {
      const source = { subscriptionId: "timeline", agentId: AGENT_ID, timestamp: agent.updatedAt };
      link?.reply({ type: "agent_stream", payload: { ...source, event } });
    },
    start(turnId: string) {
      promptQueued = false;
      rows.push({ turnId, item: { type: "user_message", text: `Prompt ${turnId}` } });
      remote.stream({ type: "turn_started", provider, turnId });
      remote.update({ status: "running" });
    },
    finish(turnId: string, patch: Partial<AgentSnapshotPayload> = {}) {
      rows.push({ turnId, item: { type: "assistant_message", text: `Reply ${turnId}` } });
      remote.update({ status: "idle", lastSettledTurnId: turnId, ...patch });
      remote.stream({ type: "turn_completed", provider, turnId });
    },
    /** Ends a turn that was stopped before the agent replied. */
    cancel(turnId: string) {
      remote.update({ status: "idle", lastSettledTurnId: turnId });
      remote.stream({ type: "turn_canceled", provider, turnId, reason: "Interrupted" });
    },
    upgrade() {
      options.legacy = false;
      agent = { ...agent, lastSettledTurnId: rows.at(-1)?.turnId ?? null };
    },
    disconnect(status: Exclude<typeof hostStatus, "online"> = "offline") {
      hostStatus = status;
      link?.drop();
      link = null;
    },
    reconnect() {
      hostStatus = "online";
    },
    directoryReads: () => directoryReads,
  };
  return remote;
}

export type RemoteHost = ReturnType<typeof createRemoteHost>;
