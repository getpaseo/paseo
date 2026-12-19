import { describe, expect, test } from "vitest";
import { LegacySubscriptions, type ObservationRequest } from "./legacy.js";
import type { ServerInfoStatusPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";

const noopSend = async () => {};
const stubCodec = {
  parseInbound: (value: unknown) => value as never,
  parseAgentSnapshot: (value: unknown) => value as never,
  matchesBrowserRegistration: () => true,
};

function makeLegacy(features?: ServerInfoStatusPayload["features"]) {
  const info = {
    features: {
      workspaceMultiplicity: true,
      selectiveAgentTimeline: true,
      explicitEventSubscriptions: true,
      ...features,
    },
  } as ServerInfoStatusPayload;
  return new LegacySubscriptions(info, noopSend, {}, stubCodec);
}

function deliveredIds(legacy: LegacySubscriptions, message: SessionOutboundMessage): string[] {
  const ids: string[] = [];
  legacy.receive(message, (delivered) => {
    const payload = "payload" in delivered ? delivered.payload : delivered;
    ids.push((payload as { subscriptionId: string }).subscriptionId);
  });
  return ids;
}

function collectDelivered(
  legacy: LegacySubscriptions,
  message: SessionOutboundMessage,
): SessionOutboundMessage[] {
  const out: SessionOutboundMessage[] = [];
  legacy.receive(message, (delivered) => out.push(delivered));
  return out;
}

function agentUpdate(agentId: string): SessionOutboundMessage {
  return {
    type: "agent_update",
    payload: { kind: "remove", agentId },
  } as SessionOutboundMessage;
}

function workspaceUpdate(id: string): SessionOutboundMessage {
  return {
    type: "workspace_update",
    payload: { kind: "remove", id },
  } as SessionOutboundMessage;
}

function workspaceLabelUpdate(): SessionOutboundMessage {
  return {
    type: "workspace.label.update",
    payload: { labels: [] },
  } as unknown as SessionOutboundMessage;
}

function browserExecute(): SessionOutboundMessage {
  return {
    type: "browser.automation.execute.request",
    payload: { requestId: "req-1" },
  } as unknown as SessionOutboundMessage;
}

function fileUpdate(subscriptionId?: string): SessionOutboundMessage {
  return {
    type: "fs.file.update",
    payload: { subscriptionId, path: "/tmp/a.txt" },
  } as unknown as SessionOutboundMessage;
}

function diffUpdate(subscriptionId?: string): SessionOutboundMessage {
  return {
    type: "checkout_diff_update",
    payload: { subscriptionId, cwd: "/repo" },
  } as unknown as SessionOutboundMessage;
}

function terminalsChanged(cwd: string): SessionOutboundMessage {
  return {
    type: "terminals_changed",
    payload: { cwd, terminals: [] },
  } as unknown as SessionOutboundMessage;
}

function terminalExit(terminalId: string): SessionOutboundMessage {
  return {
    type: "terminal_stream_exit",
    payload: { terminalId, code: 0 },
  } as unknown as SessionOutboundMessage;
}

function agentStream(
  agentId: string,
  event: Record<string, unknown> = { type: "delta" },
): SessionOutboundMessage {
  return {
    type: "agent_stream",
    payload: { agentId, event },
  } as unknown as SessionOutboundMessage;
}

function timelineReplacement(agentId: string): SessionOutboundMessage {
  return {
    type: "agent.timeline.replacement",
    payload: { agentId },
  } as unknown as SessionOutboundMessage;
}

function timelineRewind(agentId: string): SessionOutboundMessage {
  return {
    type: "agent.timeline.rewind",
    payload: { agentId },
  } as unknown as SessionOutboundMessage;
}

function statusMessage(status: string): SessionOutboundMessage {
  return {
    type: "status",
    payload: { status },
  } as unknown as SessionOutboundMessage;
}

function projectUpdate(): SessionOutboundMessage {
  return {
    type: "project.update",
    payload: { projectId: "p1" },
  } as unknown as SessionOutboundMessage;
}

describe("LegacySubscriptions dispatch", () => {
  test("routes every subscription type and rejects non-matching messages", () => {
    const legacy = makeLegacy();

    const agents = legacy.start({ type: "fetch_agents_request" });
    const workspaces = legacy.start({ type: "fetch_workspaces_request" });
    const labels = legacy.start({ type: "workspace.label.list.request" });
    const browser = legacy.start({ type: "browser.host.register.request" });
    const file = legacy.start({ type: "fs.file.subscribe.request", path: "/tmp/a.txt" });
    const diff = legacy.start({ type: "subscribe_checkout_diff_request", cwd: "/repo" });
    const terminals = legacy.start({
      type: "subscribe_terminals_request",
      cwd: "/repo",
      workspaceId: "ws-1",
    });
    const terminal = legacy.start({ type: "subscribe_terminal_request", terminalId: "term-1" });
    const timeline = legacy.start({
      type: "agent.timeline.set_subscription.request",
      agentIds: ["a-1", "a-2", "a-1"],
    });
    const events = legacy.start({
      type: "session.events.set_subscription.request",
      events: ["project.update", "status.agent_created", "project.update"],
    });
    const unknown = legacy.start({ type: "ping" as ObservationRequest["type"] });

    expect(legacy.owns(agentUpdate("a-1"))).toBe(true);
    expect(deliveredIds(legacy, agentUpdate("a-1"))).toEqual([agents.id]);

    expect(legacy.owns(workspaceUpdate("ws-1"))).toBe(true);
    expect(deliveredIds(legacy, workspaceUpdate("ws-1"))).toEqual([workspaces.id]);

    expect(legacy.owns(workspaceLabelUpdate())).toBe(true);
    expect(deliveredIds(legacy, workspaceLabelUpdate())).toEqual([labels.id]);

    expect(legacy.owns(browserExecute())).toBe(true);
    expect(deliveredIds(legacy, browserExecute())).toEqual([browser.id]);

    expect(legacy.owns(fileUpdate(file.id))).toBe(true);
    expect(deliveredIds(legacy, fileUpdate(file.id))).toEqual([file.id]);
    expect(legacy.owns(fileUpdate("other-id"))).toBe(false);
    expect(deliveredIds(legacy, fileUpdate("other-id"))).toEqual([]);
    expect(legacy.owns(fileUpdate(undefined))).toBe(false);

    expect(legacy.owns(diffUpdate(diff.id))).toBe(true);
    expect(deliveredIds(legacy, diffUpdate(diff.id))).toEqual([diff.id]);
    expect(legacy.owns(diffUpdate("other-id"))).toBe(false);
    expect(deliveredIds(legacy, diffUpdate("other-id"))).toEqual([]);

    expect(legacy.owns(terminalsChanged("/repo"))).toBe(true);
    expect(deliveredIds(legacy, terminalsChanged("/repo"))).toEqual([terminals.id]);
    expect(legacy.owns(terminalsChanged("/other"))).toBe(false);

    expect(legacy.owns(terminalExit("term-1"))).toBe(true);
    expect(deliveredIds(legacy, terminalExit("term-1"))).toEqual([terminal.id]);
    expect(legacy.owns(terminalExit("term-2"))).toBe(false);

    // Multi-agentId + deduplication of duplicate agentIds in a single interest
    expect(legacy.owns(agentStream("a-1"))).toBe(true);
    expect(deliveredIds(legacy, agentStream("a-1"))).toEqual([timeline.id]);
    expect(legacy.owns(timelineReplacement("a-2"))).toBe(true);
    expect(deliveredIds(legacy, timelineReplacement("a-2"))).toEqual([timeline.id]);
    expect(legacy.owns(timelineRewind("a-1"))).toBe(true);
    expect(deliveredIds(legacy, timelineRewind("a-1"))).toEqual([timeline.id]);
    expect(legacy.owns(agentStream("a-3"))).toBe(false);

    // Events + status.<status> mapping + deduplication of duplicate event names
    expect(legacy.owns(projectUpdate())).toBe(true);
    expect(deliveredIds(legacy, projectUpdate())).toEqual([events.id]);
    expect(legacy.owns(statusMessage("agent_created"))).toBe(true);
    expect(deliveredIds(legacy, statusMessage("agent_created"))).toEqual([events.id]);
    expect(legacy.owns(statusMessage("other"))).toBe(false);

    // Release unknown returns null and does not break anything
    expect(legacy.release(unknown.id)).toBeNull();
    expect(legacy.release("missing")).toBeNull();
  });

  test("preserves exact insertion order when primary and event interests overlap", () => {
    const legacy = makeLegacy();

    const a1 = legacy.start({ type: "fetch_agents_request" });
    const e1 = legacy.start({
      type: "session.events.set_subscription.request",
      events: ["agent_update", "fs.file.update", "agent_stream"],
    });
    const f1 = legacy.start({ type: "fs.file.subscribe.request", path: "/a" });
    const a2 = legacy.start({ type: "fetch_agents_request" });
    const t1 = legacy.start({
      type: "agent.timeline.set_subscription.request",
      agentIds: ["a-1"],
    });
    const e2 = legacy.start({
      type: "session.events.set_subscription.request",
      events: ["agent_update", "fs.file.update", "agent_stream"],
    });
    const f2 = legacy.start({ type: "fs.file.subscribe.request", path: "/b" });
    const a3 = legacy.start({ type: "fetch_agents_request" });

    // Interleaved set + set merge
    expect(deliveredIds(legacy, agentUpdate("a-1"))).toEqual([a1.id, e1.id, a2.id, e2.id, a3.id]);

    // Interleaved single + set merge (single in the middle, single at the end)
    expect(deliveredIds(legacy, fileUpdate(f1.id))).toEqual([e1.id, f1.id, e2.id]);
    expect(deliveredIds(legacy, fileUpdate(f2.id))).toEqual([e1.id, e2.id, f2.id]);

    // Single before all event interests
    const f0Legacy = makeLegacy();
    const firstFile = f0Legacy.start({ type: "fs.file.subscribe.request", path: "/0" });
    const laterEvent = f0Legacy.start({
      type: "session.events.set_subscription.request",
      events: ["fs.file.update"],
    });
    expect(deliveredIds(f0Legacy, fileUpdate(firstFile.id))).toEqual([firstFile.id, laterEvent.id]);

    // Timeline + event merge
    expect(deliveredIds(legacy, agentStream("a-1"))).toEqual([e1.id, t1.id, e2.id]);

    // Releasing middle entries preserves remaining order
    legacy.release(e1.id);
    legacy.release(a2.id);
    expect(deliveredIds(legacy, agentUpdate("a-1"))).toEqual([a1.id, e2.id, a3.id]);
    expect(deliveredIds(legacy, fileUpdate(f1.id))).toEqual([f1.id, e2.id]);
  });

  test("synthesizes agent_attention_required from attention_required agent_stream", () => {
    const legacy = makeLegacy();
    const timeline = legacy.start({
      type: "agent.timeline.set_subscription.request",
      agentIds: ["a-1"],
    });
    const attention = legacy.start({
      type: "session.events.set_subscription.request",
      events: ["agent_attention_required"],
    });

    const delivered = collectDelivered(
      legacy,
      agentStream("a-1", {
        type: "attention_required",
        reason: "permission",
        timestamp: "2026-01-01T00:00:00Z",
        shouldNotify: true,
        notification: { title: "Needs input" },
      }),
    );

    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toMatchObject({
      type: "agent_stream",
      payload: { agentId: "a-1", subscriptionId: timeline.id },
    });
    expect(delivered[1]).toMatchObject({
      type: "agent_attention_required",
      payload: {
        agentId: "a-1",
        reason: "permission",
        timestamp: "2026-01-01T00:00:00Z",
        shouldNotify: true,
        notification: { title: "Needs input" },
        subscriptionId: attention.id,
      },
    });
  });

  test("release reference-counts terminalId and (cwd, workspaceId) and cleans indexes", () => {
    const legacy = makeLegacy();

    const t1 = legacy.start({ type: "subscribe_terminal_request", terminalId: "term-1" });
    const t2 = legacy.start({ type: "subscribe_terminal_request", terminalId: "term-1" });

    expect(legacy.release(t1.id)).toBeNull();
    expect(legacy.owns(terminalExit("term-1"))).toBe(true);
    expect(deliveredIds(legacy, terminalExit("term-1"))).toEqual([t2.id]);
    expect(legacy.release(t2.id)).toEqual({
      type: "unsubscribe_terminal_request",
      terminalId: "term-1",
    });
    expect(legacy.owns(terminalExit("term-1"))).toBe(false);
    expect(deliveredIds(legacy, terminalExit("term-1"))).toEqual([]);

    // Same cwd, same workspaceId vs different workspaceId
    const c1 = legacy.start({
      type: "subscribe_terminals_request",
      cwd: "/repo",
      workspaceId: "ws-1",
    });
    const c2 = legacy.start({
      type: "subscribe_terminals_request",
      cwd: "/repo",
      workspaceId: "ws-1",
    });
    const c3 = legacy.start({
      type: "subscribe_terminals_request",
      cwd: "/repo",
      workspaceId: "ws-2",
    });

    expect(legacy.release(c1.id)).toBeNull();
    expect(legacy.release(c2.id)).toEqual({
      type: "unsubscribe_terminals_request",
      cwd: "/repo",
      workspaceId: "ws-1",
    });
    // ws-2 still holds /repo
    expect(legacy.owns(terminalsChanged("/repo"))).toBe(true);
    expect(deliveredIds(legacy, terminalsChanged("/repo"))).toEqual([c3.id]);
    expect(legacy.release(c3.id)).toEqual({
      type: "unsubscribe_terminals_request",
      cwd: "/repo",
      workspaceId: "ws-2",
    });
    expect(legacy.owns(terminalsChanged("/repo"))).toBe(false);
  });

  test("request and release compute sorted union for timeline agentIds and legacy events", () => {
    const legacy = makeLegacy();

    const tl1 = legacy.start({
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-c", "agent-a"],
    });
    const tl2 = legacy.start({
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-b", "agent-a"],
    });

    expect(legacy.request(tl2)).toEqual({
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a", "agent-b", "agent-c"],
    });
    expect(legacy.release(tl1.id)).toEqual({
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a", "agent-b"],
    });
    expect(legacy.release(tl2.id)).toEqual({
      type: "agent.timeline.set_subscription.request",
      agentIds: [],
    });

    // Test <= 5 events and > 5 events branches for legacyEventMembers()
    const ev1 = legacy.start({
      type: "session.events.set_subscription.request",
      events: ["providers_snapshot_update", "custom.1", "project.update"],
    });
    expect(legacy.request(ev1)).toEqual({
      type: "session.events.set_subscription.request",
      events: ["project.update", "providers_snapshot_update"],
    });

    const ev2 = legacy.start({
      type: "session.events.set_subscription.request",
      events: [
        "agent_permission_resolved",
        "agent_attention_required",
        "agent_permission_request",
        "custom.2",
        "custom.3",
        "custom.4",
        "custom.5",
      ],
    });
    expect(legacy.request(ev2)).toEqual({
      type: "session.events.set_subscription.request",
      events: [
        "agent_attention_required",
        "agent_permission_request",
        "agent_permission_resolved",
        "project.update",
        "providers_snapshot_update",
      ],
    });
    expect(legacy.release(ev2.id)).toEqual({
      type: "session.events.set_subscription.request",
      events: ["project.update", "providers_snapshot_update"],
    });
    expect(legacy.release(ev1.id)).toEqual({
      type: "session.events.set_subscription.request",
      events: [],
    });
  });

  test("matches baseline linear implementation across randomized register/release/owns/receive trace", () => {
    // Reference baseline implementation mirroring pre-optimization logic
    class BaselineLegacy {
      private readonly interests = new Map<string, { id: string; query: ObservationRequest }>();

      add(id: string, query: ObservationRequest) {
        this.interests.set(id, { id, query });
      }

      release(id: string): ObservationRequest | null {
        const interest = this.interests.get(id);
        if (!interest) return null;
        this.interests.delete(id);
        const { query } = interest;
        switch (query.type) {
          case "agent.timeline.set_subscription.request": {
            const members = new Set<string>();
            for (const item of this.interests.values()) {
              if (item.query.type !== query.type) continue;
              for (const v of item.query.agentIds as string[]) members.add(v);
            }
            return { ...query, agentIds: [...members].sort() };
          }
          case "session.events.set_subscription.request": {
            const legacySet = new Set([
              "project.update",
              "providers_snapshot_update",
              "agent_attention_required",
              "agent_permission_request",
              "agent_permission_resolved",
            ]);
            const members = new Set<string>();
            for (const item of this.interests.values()) {
              if (item.query.type !== query.type) continue;
              for (const v of item.query.events as string[]) members.add(v);
            }
            return { ...query, events: [...members].sort().filter((e) => legacySet.has(e)) };
          }
          case "fs.file.subscribe.request":
            return { type: "fs.file.unsubscribe.request", subscriptionId: id };
          case "subscribe_checkout_diff_request":
            return { type: "unsubscribe_checkout_diff_request", subscriptionId: id };
          case "subscribe_terminal_request":
            if (
              [...this.interests.values()].some(
                (item) =>
                  item.query.type === query.type && item.query.terminalId === query.terminalId,
              )
            )
              return null;
            return { type: "unsubscribe_terminal_request", terminalId: query.terminalId };
          case "subscribe_terminals_request":
            if (
              [...this.interests.values()].some(
                (item) =>
                  item.query.type === query.type &&
                  item.query.cwd === query.cwd &&
                  item.query.workspaceId === query.workspaceId,
              )
            )
              return null;
            return {
              type: "unsubscribe_terminals_request",
              cwd: query.cwd,
              workspaceId: query.workspaceId,
            };
          default:
            return null;
        }
      }

      owns(message: SessionOutboundMessage): boolean {
        return [...this.interests.values()].some((interest) => this.matches(interest, message));
      }

      receive(
        message: SessionOutboundMessage,
        deliver: (message: SessionOutboundMessage) => void,
      ): void {
        const updates: SessionOutboundMessage[] = [message];
        if (
          message.type === "agent_stream" &&
          message.payload.event.type === "attention_required"
        ) {
          const { agentId, event } = message.payload;
          updates.push({
            type: "agent_attention_required",
            payload: {
              agentId,
              reason: event.reason,
              timestamp: event.timestamp,
              shouldNotify: event.shouldNotify,
              ...(event.notification ? { notification: event.notification } : {}),
            },
          });
        }
        for (const update of updates) {
          for (const interest of this.interests.values()) {
            if (!this.matches(interest, update)) continue;
            deliver(
              ("payload" in update
                ? { ...update, payload: { ...update.payload, subscriptionId: interest.id } }
                : { ...update, subscriptionId: interest.id }) as SessionOutboundMessage,
            );
          }
        }
      }

      private matches(
        { id, query }: { id: string; query: ObservationRequest },
        message: SessionOutboundMessage,
      ): boolean {
        switch (query.type) {
          case "fetch_agents_request":
            return message.type === "agent_update";
          case "fetch_workspaces_request":
            return message.type === "workspace_update";
          case "workspace.label.list.request":
            return message.type === "workspace.label.update";
          case "fs.file.subscribe.request":
            return message.type === "fs.file.update" && message.payload.subscriptionId === id;
          case "subscribe_checkout_diff_request":
            return message.type === "checkout_diff_update" && message.payload.subscriptionId === id;
          case "subscribe_terminals_request":
            return message.type === "terminals_changed" && message.payload.cwd === query.cwd;
          case "subscribe_terminal_request":
            return (
              message.type === "terminal_stream_exit" &&
              message.payload.terminalId === query.terminalId
            );
          case "agent.timeline.set_subscription.request":
            return (
              (message.type === "agent_stream" ||
                message.type === "agent.timeline.replacement" ||
                message.type === "agent.timeline.rewind") &&
              (query.agentIds as string[]).includes(message.payload.agentId)
            );
          case "session.events.set_subscription.request":
            return (query.events as string[]).includes(
              message.type === "status" ? `status.${message.payload.status}` : message.type,
            );
          case "browser.host.register.request":
            return message.type === "browser.automation.execute.request";
          default:
            return false;
        }
      }
    }

    // Deterministic PRNG (mulberry32)
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

    const legacy = makeLegacy();
    const baseline = new BaselineLegacy();
    const activeIds: string[] = [];
    const fileIds: string[] = [];
    const diffIds: string[] = [];

    const agentPool = ["a0", "a1", "a2", "a3", "a4", "a5"];
    const cwdPool = ["/repo/a", "/repo/b", "/repo/c"];
    const wsPool = ["ws1", "ws2", undefined];
    const termPool = ["t0", "t1", "t2", "t3"];
    const eventPool = [
      "project.update",
      "providers_snapshot_update",
      "agent_attention_required",
      "agent_permission_request",
      "agent_permission_resolved",
      "status.agent_created",
      "status.other",
      "agent_update",
      "fs.file.update",
      "checkout_diff_update",
      "agent_stream",
      "terminals_changed",
    ];

    const makeQuery = (): ObservationRequest => {
      const r = Math.floor(rand() * 10);
      switch (r) {
        case 0:
          return { type: "fetch_agents_request" };
        case 1:
          return { type: "fetch_workspaces_request" };
        case 2:
          return { type: "workspace.label.list.request" };
        case 3:
          return { type: "browser.host.register.request" };
        case 4:
          return { type: "fs.file.subscribe.request", path: "/file" };
        case 5:
          return { type: "subscribe_checkout_diff_request", cwd: pick(cwdPool) };
        case 6:
          return {
            type: "subscribe_terminals_request",
            cwd: pick(cwdPool),
            workspaceId: pick(wsPool),
          };
        case 7:
          return { type: "subscribe_terminal_request", terminalId: pick(termPool) };
        case 8: {
          const count = 1 + Math.floor(rand() * 4);
          return {
            type: "agent.timeline.set_subscription.request",
            agentIds: Array.from({ length: count }, () => pick(agentPool)),
          };
        }
        default: {
          const count = 1 + Math.floor(rand() * 4);
          return {
            type: "session.events.set_subscription.request",
            events: Array.from({ length: count }, () => pick(eventPool)),
          };
        }
      }
    };

    const makeMessage = (): SessionOutboundMessage => {
      const r = Math.floor(rand() * 13);
      switch (r) {
        case 0:
          return agentUpdate(pick(agentPool));
        case 1:
          return workspaceUpdate("ws1");
        case 2:
          return workspaceLabelUpdate();
        case 3:
          return browserExecute();
        case 4:
          return fileUpdate(fileIds.length > 0 && rand() < 0.7 ? pick(fileIds) : "missing-file");
        case 5:
          return diffUpdate(diffIds.length > 0 && rand() < 0.7 ? pick(diffIds) : "missing-diff");
        case 6:
          return terminalsChanged(pick(cwdPool));
        case 7:
          return terminalExit(pick(termPool));
        case 8:
          return agentStream(pick(agentPool));
        case 9:
          return agentStream(pick(agentPool), {
            type: "attention_required",
            reason: "input",
            timestamp: "2026-01-01T00:00:00Z",
            shouldNotify: false,
          });
        case 10:
          return timelineReplacement(pick(agentPool));
        case 11:
          return timelineRewind(pick(agentPool));
        default:
          return rand() < 0.5 ? statusMessage(pick(["agent_created", "other"])) : projectUpdate();
      }
    };

    for (let step = 0; step < 300; step++) {
      if (activeIds.length < 40 && (activeIds.length < 10 || rand() < 0.55)) {
        const query = makeQuery();
        const interest = legacy.start(query);
        baseline.add(interest.id, query);
        activeIds.push(interest.id);
        if (query.type === "fs.file.subscribe.request") fileIds.push(interest.id);
        if (query.type === "subscribe_checkout_diff_request") diffIds.push(interest.id);
      } else if (activeIds.length > 0 && rand() < 0.35) {
        const idx = Math.floor(rand() * activeIds.length);
        const id = activeIds.splice(idx, 1)[0]!;
        expect(legacy.release(id)).toEqual(baseline.release(id));
      }

      for (let m = 0; m < 5; m++) {
        const msg = makeMessage();
        expect(legacy.owns(msg)).toBe(baseline.owns(msg));
        const optDelivered: SessionOutboundMessage[] = [];
        const baseDelivered: SessionOutboundMessage[] = [];
        legacy.receive(msg, (d) => optDelivered.push(d));
        baseline.receive(msg, (d) => baseDelivered.push(d));
        expect(optDelivered).toEqual(baseDelivered);
      }
    }
  });
});

test("delivers to a matching event subscription added during dispatch", () => {
  const legacy = makeLegacy();
  const original = legacy.start({ type: "fetch_agents_request" } as ObservationRequest);
  const ids: string[] = [];
  let added: string | undefined;
  legacy.receive(agentUpdate("agent"), (message) => {
    const payload = "payload" in message ? message.payload : message;
    const id = (payload as { subscriptionId: string }).subscriptionId;
    ids.push(id);
    if (id === original.id) {
      added = legacy.start({
        type: "session.events.set_subscription.request",
        events: ["agent_update"],
      } as ObservationRequest).id;
    }
  });
  expect(ids).toEqual([original.id, added]);
});
