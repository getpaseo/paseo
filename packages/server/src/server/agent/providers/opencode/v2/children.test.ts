import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { describe, expect, test, vi } from "vitest";

import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { OpenCodeHttpError } from "../http-error.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { SessionChildren } from "./children.js";
import { ProviderSubagentStore } from "../../../provider-subagents/store.js";
import { AgentTimeline } from "../../../timeline/index.js";

function setup() {
  const harness = new V2Harness();
  const child: SessionInfo = {
    ...harness.info,
    id: "child",
    parentID: "session",
    title: "Check the worker model",
    agent: "worker",
    model: { providerID: "test", id: "worker-model", variant: "xhigh" },
    tokens: { input: 10000, output: 3000, reasoning: 2000, cache: { read: 3000, write: 800 } },
  };
  harness.api.session.list = async (input) => ({
    data: input?.parentID === "session" ? [child] : [],
    cursor: {},
  });
  harness.api.session.get = async () => child;
  const events: AgentStreamEvent[] = [];
  const children = new SessionChildren({
    client: () => harness.api,
    id: "session",
    emit: (event) => events.push(event),
    reconcilePermissions: async () => {},
  });
  const upserts = () =>
    events.flatMap((event) =>
      event.type === "provider_subagent" && event.event.type === "upsert" ? [event.event] : [],
    );
  return { children, child, upserts };
}

function setupTree() {
  const harness = new V2Harness();
  const sessions = new Map<string, SessionInfo>(
    [
      { ...harness.info, id: "first", parentID: "session" },
      { ...harness.info, id: "second", parentID: "session" },
      { ...harness.info, id: "grandchild", parentID: "first" },
    ].map((info) => [info.id, info]),
  );
  harness.api.session.list = async (input) => ({
    data: [...sessions.values()].filter((info) => info.parentID === input?.parentID),
    cursor: {},
  });
  harness.api.session.get = async ({ sessionID }) => {
    const info = sessions.get(sessionID);
    if (!info) throw { _tag: "SessionNotFoundError", sessionID };
    return info;
  };
  const store = new ProviderSubagentStore(new AgentTimeline());
  const children = new SessionChildren({
    client: () => harness.api,
    id: "session",
    emit: (event) => {
      if (event.type === "provider_subagent") void store.apply("parent", "opencode", event.event);
    },
    reconcilePermissions: async () => {},
  });
  const ids = async () => (await store.list("parent")).map((child) => child.id).sort();
  return { harness, sessions, children, ids, store };
}

describe("OpenCode v2 child presentation", () => {
  test.each(["deletion event", "reconnect"])("removes a deleted child on %s", async (trigger) => {
    const harness = new V2Harness();
    const child: SessionInfo = { ...harness.info, id: "child", parentID: "session" };
    let exists = true;
    harness.api.session.list = async (input) => ({
      data: exists && input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.session.get = async () => {
      if (!exists) throw { _tag: "SessionNotFoundError", sessionID: child.id };
      return child;
    };
    harness.api.session.active = async () => (exists ? { child: { type: "running" } } : {});
    const store = new ProviderSubagentStore(new AgentTimeline());
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => {
        if (event.type === "provider_subagent") void store.apply("parent", "opencode", event.event);
      },
      reconcilePermissions: async () => {},
    });
    await children.reconcile("session");
    expect(await store.list("parent")).toMatchObject([{ id: "child", status: "running" }]);
    exists = false;
    if (trigger === "reconnect") await children.reconcile("session");
    else
      children.enqueue({
        id: "deleted",
        created: 2,
        type: "session.deleted",
        durable: { aggregateID: "child", seq: 1, version: 1 },
        data: { sessionID: "child" },
      });
    expect(await store.list("parent")).toEqual([]);
  });

  test.each(["deletion event", "reconnect"])(
    "removes a deleted child's descendants on %s without removing its sibling",
    async (trigger) => {
      const { sessions, children, ids } = setupTree();
      await children.reconcile("session");
      expect(await ids()).toEqual(["first", "grandchild", "second"]);
      sessions.delete("first");
      sessions.delete("grandchild");
      if (trigger === "reconnect") await children.reconcile("session");
      else
        children.enqueue({
          id: "deleted",
          created: 2,
          type: "session.deleted",
          durable: { aggregateID: "first", seq: 1, version: 1 },
          data: { sessionID: "first" },
        });
      expect(await ids()).toEqual(["second"]);
    },
  );

  test("retains children on later pages and when reconciling only another subtree", async () => {
    const { harness, sessions, children, ids } = setupTree();
    await children.reconcile("session");
    const list = harness.api.session.list;
    harness.api.session.list = async (input) => {
      if (input?.cursor === "second-page") return { data: [sessions.get("second")!], cursor: {} };
      if (input?.parentID === "session")
        return { data: [sessions.get("first")!], cursor: { next: "second-page" } };
      return list(input);
    };
    await children.reconcile("session");
    await children.reconcile("first");
    expect(await ids()).toEqual(["first", "grandchild", "second"]);
  });

  test.each(["present", "deleted"])(
    "reconciles a live child skipped by the reconnect cursor when its grandchild is %s",
    async (grandchild) => {
      const { harness, sessions, children, ids, store } = setupTree();
      for (let i = 3; i <= 101; i++) {
        sessions.set(`child-${i}`, {
          ...harness.info,
          id: `child-${i}`,
          parentID: "session",
          time: { created: i, updated: i },
        });
      }
      sessions.get("second")!.time = { created: 2, updated: 2 };
      await children.reconcile("session");
      const expected = await ids();
      expect(expected).toHaveLength(102);
      if (grandchild === "deleted") sessions.delete("grandchild");
      const remaining = expected.filter((id) => grandchild === "present" || id !== "grandchild");
      const list = harness.api.session.list;
      harness.api.session.list = async (input) => {
        if (input?.parentID !== "session" && !input?.cursor) return list(input);
        const page = [...sessions.values()]
          .filter((info) => info.parentID === "session")
          .filter((info) => !input.cursor || info.time.updated < Number(input.cursor))
          .sort((a, b) => b.time.updated - a.time.updated)
          .slice(0, input.limit);
        const next = page.length === input.limit ? String(page.at(-1)!.time.updated) : undefined;
        if (!input.cursor) {
          // The oldest child was not on page one. Updating it moves it ahead of that page's cursor.
          const first = sessions.get("first")!;
          first.time = { ...first.time, updated: 200 };
          first.title = "Updated during reconnect";
        }
        return { data: page, cursor: { next } };
      };
      await children.reconcile("session");
      expect(await ids()).toEqual(remaining);
      expect((await store.list("parent")).find((child) => child.id === "first")).toMatchObject({
        title: "Updated during reconnect",
      });
      const get = harness.api.session.get;
      let queuedReads = 0;
      harness.api.session.get = async (input, options) => {
        if (input.sessionID === "first") queuedReads += 1;
        return get(input, options);
      };
      try {
        children.enqueue({
          id: "queued-update",
          created: 200,
          type: "session.execution.started",
          durable: { aggregateID: "first", seq: 1, version: 1 },
          data: { sessionID: "first" },
        });
        await expect.poll(() => queuedReads).toBe(1);
        expect(await ids()).toEqual(remaining);
        expect((await store.list("parent")).find((child) => child.id === "first")).toMatchObject({
          title: "Updated during reconnect",
        });
      } finally {
        children.close();
      }
    },
  );

  test("retains an absent child's subtree when its existence cannot be confirmed", async () => {
    const { harness, sessions, children, ids } = setupTree();
    await children.reconcile("session");
    sessions.delete("first");
    sessions.delete("grandchild");
    const get = harness.api.session.get;
    harness.api.session.get = async () => {
      throw new Error("Provider disconnected");
    };
    await children.reconcile("session");
    expect(await ids()).toEqual(["first", "grandchild", "second"]);
    harness.api.session.get = get;
    await children.reconcile("session");
    expect(await ids()).toEqual(["second"]);
  });

  test("reconciles the other children when one child's working directory is gone", async () => {
    const harness = new V2Harness();
    const sessions = [
      { ...harness.info, id: "gone", parentID: "session" },
      { ...harness.info, id: "available", parentID: "session" },
    ];
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? sessions : [],
      cursor: {},
    });
    harness.api.session.get = async ({ sessionID }) => sessions.find((s) => s.id === sessionID)!;
    const locationNotFound = () =>
      new Error("Transport", {
        cause: new OpenCodeHttpError({
          operation: "permission.list",
          status: 404,
          html: false,
          errorTag: "LocationNotFoundError",
        }),
      });
    const reconciled: string[] = [];
    const store = new ProviderSubagentStore(new AgentTimeline());
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => {
        if (event.type === "provider_subagent") void store.apply("parent", "opencode", event.event);
      },
      reconcilePermissions: async (id) => {
        if (id === "gone") throw locationNotFound();
        reconciled.push(id);
      },
    });

    await children.reconcile("session");

    expect(reconciled).toEqual(["available"]);
    expect((await store.list("parent")).map((child) => child.id)).toEqual(["available"]);
  });

  test("restores the other adoptions when one child's working directory is gone", async () => {
    const harness = new V2Harness();
    const sessions = [
      { ...harness.info, id: "gone", parentID: "session" },
      { ...harness.info, id: "available", parentID: "session" },
    ];
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? sessions : [],
      cursor: {},
    });
    harness.api.session.get = async ({ sessionID }) => sessions.find((s) => s.id === sessionID)!;
    const adopted: string[] = [];
    let failing = false;
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: () => {},
      reconcilePermissions: async () => {},
      adoptChild: async (id) => {
        if (failing && id === "gone") {
          throw new Error("Transport", {
            cause: new OpenCodeHttpError({
              operation: "session.environment",
              status: 404,
              html: false,
              errorTag: "LocationNotFoundError",
            }),
          });
        }
        if (failing) adopted.push(id);
      },
    });
    await children.reconcile("session");
    failing = true;

    await children.restoreAdoptions();

    expect(adopted).toEqual(["available"]);
  });

  test("keeps missing children when a listing fails before its last page", async () => {
    const { harness, sessions, children, ids } = setupTree();
    await children.reconcile("session");
    sessions.delete("first");
    sessions.delete("grandchild");
    const list = harness.api.session.list;
    harness.api.session.list = async (input) => {
      if (input?.cursor) throw new Error("Provider disconnected");
      if (input?.parentID === "session")
        return { data: [sessions.get("second")!], cursor: { next: "second-page" } };
      return list(input);
    };
    await expect(children.reconcile("session")).rejects.toThrow("Provider disconnected");
    expect(await ids()).toEqual(["first", "grandchild", "second"]);
    harness.api.session.list = list;
    await children.reconcile("session");
    expect(await ids()).toEqual(["second"]);
  });

  test("restores agent, model, variant and all token categories in the child subtitle", async () => {
    const { children, upserts } = setup();
    await children.reconcile("session");
    expect(upserts()).toEqual([
      expect.objectContaining({
        id: "child",
        title: "Check the worker model",
        parentSubagentId: null,
        status: "completed",
        subtitle: "worker · worker-model · Extra High · 18.8k tokens",
      }),
    ]);
    await children.reconcile("session");
    expect(upserts()).toHaveLength(1);
  });

  test("publishes changed child facts on live events even when its timestamp is unchanged", async () => {
    const { children, child, upserts } = setup();
    try {
      children.enqueue({
        id: "created",
        created: 1,
        type: "session.created",
        durable: { aggregateID: child.id, seq: 1, version: 1 },
        data: {
          sessionID: child.id,
          projectID: "project",
          location: child.location,
          parentID: child.parentID,
          slug: child.id,
          version: "2.4.2",
        },
      });
      await expect.poll(() => upserts()).toHaveLength(1);
      child.model = { providerID: "test", id: "next-model", variant: "low" };
      child.tokens.output += 1200;
      children.enqueue({
        id: "finished",
        created: 2,
        type: "session.execution.succeeded",
        durable: { aggregateID: "child", seq: 1, version: 1 },
        data: { sessionID: "child" },
      });
      await expect.poll(() => upserts()).toHaveLength(2);
      expect(upserts().map((event) => event.subtitle)).toEqual([
        "worker · worker-model · Extra High · 18.8k tokens",
        "worker · next-model · Low · 20k tokens",
      ]);
    } finally {
      children.close();
    }
  });

  test("keeps available agent information before a child has a model or token usage", async () => {
    const { children, child, upserts } = setup();
    delete child.model;
    child.tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    await children.reconcile("session");
    expect(upserts()[0]).toMatchObject({ title: "Check the worker model", subtitle: "worker" });
  });

  test("coalesces rapid child delta bursts via enqueue and syncs child messages from the tail", async () => {
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "child",
      parentID: "session",
      title: "Worker",
    };
    let getCalls = 0;
    const messageCalls: Array<{ order?: string; cursor?: string }> = [];
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.session.get = async () => {
      getCalls += 1;
      return child;
    };
    const originalList = harness.api.message.list;
    harness.api.message.list = async (input, options) => {
      messageCalls.push({ order: input.order, cursor: input.cursor });
      return originalList(input, options);
    };
    const events: AgentStreamEvent[] = [];
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => events.push(event),
      reconcilePermissions: async () => {},
      deltaDebounceMs: 30,
    });
    try {
      harness.history.push({
        id: "c-u-0",
        type: "user",
        text: "initial prompt",
        time: { created: 1 },
      });
      await children.reconcile("session");
      getCalls = 0;
      messageCalls.length = 0;
      harness.history.push({
        id: "c-msg-1",
        type: "assistant",
        agent: "worker",
        model: { providerID: "test", id: "model" },
        time: { created: 10 },
        content: [{ type: "text", text: "hello world" }],
      });
      for (let i = 0; i < 40; i++) {
        children.enqueue({
          id: `d-${i}`,
          created: 10 + i,
          type: "session.text.delta",
          data: { sessionID: "child", assistantMessageID: "c-msg-1", ordinal: 0, delta: "a" },
        });
      }
      // Enqueue is synchronous and coalesces the 40-delta burst into a single tail sync.
      expect(getCalls).toBe(0);
      await expect.poll(() => getCalls).toBe(1);
      expect(messageCalls.length).toBeGreaterThan(0);
      expect(messageCalls.every((call) => call.order === "desc")).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "provider_subagent" &&
            event.event.type === "timeline" &&
            event.event.item.type === "assistant_message" &&
            event.event.item.text === "hello world",
        ),
      ).toBe(true);
    } finally {
      children.close();
    }
  });

  test("preserves delta debounce under sustained streaming while flushing non-delta events immediately", async () => {
    vi.useFakeTimers();
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "child",
      parentID: "session",
      title: "Worker",
    };
    let getCalls = 0;
    let releaseGet: (() => void) | null = null;
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.session.get = async () => {
      getCalls += 1;
      await new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      return child;
    };
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: () => {},
      reconcilePermissions: async () => {},
      deltaDebounceMs: 50,
    });
    try {
      await children.reconcile("session");
      getCalls = 0;

      // Batch 1: delta triggers after 50ms.
      children.enqueue({
        id: "d-1",
        created: 1,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "m1", ordinal: 0, delta: "a" },
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(getCalls).toBe(1);

      // More deltas arrive while batch 1 is in flight; release batch 1 and verify the debounce holds.
      for (let i = 2; i <= 5; i++) {
        children.enqueue({
          id: `d-${i}`,
          created: i,
          type: "session.text.delta",
          data: { sessionID: "child", assistantMessageID: "m1", ordinal: 0, delta: "b" },
        });
      }
      releaseGet?.();
      releaseGet = null;
      await vi.advanceTimersByTimeAsync(49);
      expect(getCalls).toBe(1);

      // Batch 2 runs once the full 50ms debounce elapses.
      await vi.advanceTimersByTimeAsync(1);
      expect(getCalls).toBe(2);

      // A non-delta event arriving while batch 2 is in flight flushes at 0ms right after batch 2 finishes.
      children.enqueue({
        id: "done",
        created: 10,
        type: "session.execution.succeeded",
        durable: { aggregateID: "child", seq: 1, version: 1 },
        data: { sessionID: "child" },
      });
      releaseGet?.();
      releaseGet = null;
      await vi.advanceTimersByTimeAsync(0);
      expect(getCalls).toBe(3);
      releaseGet?.();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      children.close();
      vi.useRealTimers();
    }
  });

  test("hoists session.active once per reconcile pass and skips unchanged settled historical children", async () => {
    const harness = new V2Harness();
    const settledChildren: SessionInfo[] = Array.from({ length: 10 }, (_, i) => ({
      ...harness.info,
      id: `settled-${i}`,
      parentID: "session",
      title: `Worker ${i}`,
      outcome: "succeeded",
      time: { created: i + 1, updated: i + 100, idle: i + 100 },
    }));
    const childMessages = new Map(
      settledChildren.map((child, i) => [
        child.id,
        [
          {
            id: `${child.id}-u1`,
            type: "user" as const,
            text: `Prompt ${i}`,
            time: { created: i + 1 },
          },
          {
            id: `${child.id}-a1`,
            type: "assistant" as const,
            agent: "worker",
            model: { providerID: "test", id: "model" },
            time: { created: i + 2, completed: i + 3 },
            content: [{ type: "text" as const, text: `Done ${i}` }],
          },
        ],
      ]),
    );
    let activeCalls = 0;
    let listCalls = 0;
    let messageCalls = 0;
    let permissionCalls = 0;
    harness.api.session.active = async () => {
      activeCalls += 1;
      return {};
    };
    harness.api.session.list = async (input) => {
      listCalls += 1;
      return {
        data: input?.parentID === "session" ? settledChildren : [],
        cursor: {},
      };
    };
    harness.api.message.list = async (input) => {
      messageCalls += 1;
      return { data: childMessages.get(input.sessionID) ?? [], cursor: {} };
    };
    const events: AgentStreamEvent[] = [];
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => events.push(event),
      reconcilePermissions: async () => {
        permissionCalls += 1;
      },
    });
    try {
      await children.reconcile("session");
      expect(activeCalls).toBe(1);
      expect(permissionCalls).toBe(10);

      // Second reconcile with unchanged settled children should not re-fetch permissions,
      // messages, or leaf child listings, and still call session.active only once.
      activeCalls = 0;
      listCalls = 0;
      messageCalls = 0;
      permissionCalls = 0;
      await children.reconcile("session");
      expect(activeCalls).toBe(1);
      expect(listCalls).toBe(1);
      expect(messageCalls).toBe(0);
      expect(permissionCalls).toBe(0);

      // Creating a new child via SSE should reconcile only the new child without re-listing siblings.
      const fresh: SessionInfo = {
        ...harness.info,
        id: "child-new",
        parentID: "session",
        title: "Fresh worker",
        time: { created: 500, updated: 500 },
      };
      settledChildren.push(fresh);
      harness.api.session.get = async ({ sessionID }) =>
        settledChildren.find((item) => item.id === sessionID)!;
      activeCalls = 0;
      listCalls = 0;
      messageCalls = 0;
      permissionCalls = 0;
      children.enqueue({
        id: "created-new",
        created: 500,
        type: "session.created",
        durable: { aggregateID: fresh.id, seq: 1, version: 1 },
        data: {
          sessionID: fresh.id,
          projectID: "project",
          location: fresh.location,
          parentID: fresh.parentID,
          slug: fresh.id,
          version: "2.4.2",
        },
      });
      const hasFreshUpsert = () =>
        events.some(
          (event) =>
            event.type === "provider_subagent" &&
            event.event.type === "upsert" &&
            event.event.id === "child-new",
        );
      await expect.poll(hasFreshUpsert).toBe(true);
      expect(listCalls).toBe(0);
      expect(permissionCalls).toBe(1);
      expect(activeCalls).toBe(1);
    } finally {
      children.close();
    }
  });

  test("applies live child text and reasoning deltas locally without polling HTTP", async () => {
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "active-child",
      parentID: "session",
      title: "Streaming worker",
    };
    let getCalls = 0;
    let activeCalls = 0;
    let messageCalls = 0;
    let permissionCalls = 0;
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.session.active = async () => {
      activeCalls += 1;
      return { "active-child": { type: "running" } };
    };
    harness.api.session.get = async () => {
      getCalls += 1;
      return child;
    };
    harness.api.message.list = async () => {
      messageCalls += 1;
      return {
        data: [
          { id: "u1", type: "user", text: "work", time: { created: 1 } },
          {
            id: "m1",
            type: "assistant",
            agent: "worker",
            model: { providerID: "test", id: "model" },
            time: { created: 2 },
            content: [],
          },
        ],
        cursor: {},
      };
    };
    const events: AgentStreamEvent[] = [];
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => events.push(event),
      reconcilePermissions: async () => {
        permissionCalls += 1;
      },
      deltaDebounceMs: 20,
    });
    try {
      await children.reconcile("session");
      getCalls = 0;
      activeCalls = 0;
      messageCalls = 0;
      permissionCalls = 0;
      events.length = 0;

      children.enqueue({
        id: "rs",
        created: 1,
        type: "session.reasoning.started",
        data: { sessionID: "active-child", assistantMessageID: "m1", ordinal: 0 },
      });
      children.enqueue({
        id: "r1",
        created: 2,
        type: "session.reasoning.delta",
        data: { sessionID: "active-child", assistantMessageID: "m1", ordinal: 0, delta: "plan" },
      });
      children.enqueue({
        id: "ts",
        created: 3,
        type: "session.text.started",
        data: { sessionID: "active-child", assistantMessageID: "m1", ordinal: 0 },
      });
      for (const chunk of ["Hel", "lo ", "world"]) {
        children.enqueue({
          id: `t-${chunk}`,
          created: 4,
          type: "session.text.delta",
          data: { sessionID: "active-child", assistantMessageID: "m1", ordinal: 0, delta: chunk },
        });
      }

      // Wait longer than deltaDebounceMs to prove no delayed HTTP poll was scheduled.
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(getCalls).toBe(0);
      expect(activeCalls).toBe(0);
      expect(messageCalls).toBe(0);
      expect(permissionCalls).toBe(0);

      const timelineItems = events.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "timeline"
          ? [event.event.item]
          : [],
      );
      expect(timelineItems).toEqual([
        { type: "reasoning", text: "plan" },
        { type: "assistant_message", text: "Hel", messageId: "m1" },
        { type: "assistant_message", text: "lo ", messageId: "m1" },
        { type: "assistant_message", text: "world", messageId: "m1" },
      ]);
    } finally {
      children.close();
    }
  });

  test("skips wasted descending pages when syncing an empty child with more than 200 messages", async () => {
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "large-child",
      parentID: "session",
      title: "Large worker",
      outcome: "succeeded",
      time: { created: 1, updated: 300, idle: 300 },
    };
    const fullMessages = Array.from({ length: 220 }, (_, i) => ({
      id: `m-${i}`,
      type: "assistant" as const,
      agent: "worker",
      model: { providerID: "test", id: "model" },
      time: { created: i + 1, completed: i + 1 },
      content: [{ type: "text" as const, text: `msg ${i}` }],
    }));
    const calls: Array<{ order?: string; limit?: number; cursor?: string }> = [];
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.message.list = async (input) => {
      calls.push({ order: input.order, limit: input.limit, cursor: input.cursor });
      const offset = input.cursor ? Number(input.cursor) : 0;
      const ordered = input.order === "desc" ? fullMessages.toReversed() : fullMessages;
      const slice = ordered.slice(offset, offset + (input.limit ?? 100));
      const next =
        offset + slice.length < ordered.length ? String(offset + slice.length) : undefined;
      return { data: slice, cursor: next ? { next } : {} };
    };
    const emitted: AgentStreamEvent[] = [];
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => emitted.push(event),
      reconcilePermissions: async () => {},
    });
    try {
      await children.reconcile("session");
      expect(calls.filter((c) => c.order === "desc")).toEqual([]);
      expect(calls).toHaveLength(3);
      const timelineCount = emitted.filter(
        (event) => event.type === "provider_subagent" && event.event.type === "timeline",
      ).length;
      expect(timelineCount).toBe(220);

      // Resuming the settled child with one new message must emit only the new message, not replay 220.
      fullMessages.push({
        id: "m-220",
        type: "assistant",
        agent: "worker",
        model: { providerID: "test", id: "model" },
        time: { created: 221, completed: 221 },
        content: [{ type: "text", text: "msg 220" }],
      });
      child.time = { created: 1, updated: 400, idle: 400 };
      emitted.length = 0;
      calls.length = 0;
      await children.reconcile("session");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.order).toBe("desc");
      expect(
        emitted.flatMap((event) =>
          event.type === "provider_subagent" && event.event.type === "timeline"
            ? [event.event.item]
            : [],
        ),
      ).toEqual([{ type: "assistant_message", text: "msg 220", messageId: "m-220" }]);
    } finally {
      children.close();
    }
  });

  test("child resumed while a settling reconcile is in flight does not duplicate live-streamed text", async () => {
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "child",
      parentID: "session",
      time: { created: 1, updated: 5 },
    };
    const u1: SessionMessageInfo = {
      id: "u1",
      type: "user",
      text: "go",
      time: { created: 1 },
    };
    const m1: SessionMessageInfo = {
      id: "m1",
      type: "assistant",
      agent: "w",
      model: { providerID: "p", id: "m" },
      time: { created: 2, completed: 3 },
      content: [{ type: "text", text: "done" }],
    };
    const u2: SessionMessageInfo = {
      id: "u2",
      type: "user",
      text: "again",
      time: { created: 4 },
    };
    const m2: SessionMessageInfo = {
      id: "m2",
      type: "assistant",
      agent: "w",
      model: { providerID: "p", id: "m" },
      time: { created: 5 },
      content: [{ type: "text", text: "Hello world" }],
    };
    let running = false;
    let gate: (() => void) | null = null;
    let snapshot: SessionMessageInfo[] = [u1, m1];
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.session.active = async () => (running ? { child: { type: "running" } } : {});
    harness.api.session.get = async () => child;
    harness.api.message.list = async (input) => {
      const data = [...snapshot];
      if (gate === null && !running) {
        await new Promise<void>((resolve) => {
          gate = resolve;
        });
      }
      return { data: input.order === "desc" ? data.toReversed() : data, cursor: {} };
    };
    const events: AgentStreamEvent[] = [];
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => events.push(event),
      reconcilePermissions: async () => {},
      deltaDebounceMs: 5,
    });
    try {
      const pending = children.reconcile("session");
      await expect.poll(() => gate !== null).toBe(true);
      // Child resumes while the completed-status reconcile is in flight.
      children.enqueue({
        id: "s",
        created: 1,
        type: "session.text.started",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0 },
      });
      children.enqueue({
        id: "d",
        created: 1,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0, delta: "Hello" },
      });
      gate!();
      await pending;
      running = true;
      snapshot = [u1, m1, u2, m2];
      children.enqueue({
        id: "d2",
        created: 1,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0, delta: " world" },
      });
      const collectM2 = () =>
        events
          .flatMap((event) =>
            event.type === "provider_subagent" &&
            event.event.type === "timeline" &&
            event.event.item.type === "assistant_message" &&
            event.event.item.messageId === "m2"
              ? [event.event.item.text]
              : [],
          )
          .join("");
      await expect.poll(collectM2).toBe("Hello world");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(collectM2()).toBe("Hello world");
    } finally {
      children.close();
    }
  });

  test("stale settling reconcile does not discard an active live-streaming child timeline", async () => {
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "child",
      parentID: "session",
      time: { created: 1, updated: 5 },
    };
    const u1: SessionMessageInfo = { id: "u1", type: "user", text: "go", time: { created: 1 } };
    const m1: SessionMessageInfo = {
      id: "m1",
      type: "assistant",
      agent: "w",
      model: { providerID: "p", id: "m" },
      time: { created: 2, completed: 3 },
      content: [{ type: "text", text: "done" }],
    };
    const u2: SessionMessageInfo = { id: "u2", type: "user", text: "again", time: { created: 4 } };
    const m2Empty: SessionMessageInfo = {
      id: "m2",
      type: "assistant",
      agent: "w",
      model: { providerID: "p", id: "m" },
      time: { created: 5 },
      content: [],
    };
    const m2Full: SessionMessageInfo = {
      ...m2Empty,
      content: [{ type: "text", text: "Hello world" }],
    };

    let running = true;
    let snapshot: SessionMessageInfo[] = [u1, m1, u2, m2Empty];
    let gate: (() => void) | null = null;
    let blockNextList = false;
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.session.active = async () => (running ? { child: { type: "running" } } : {});
    harness.api.session.get = async () => child;
    harness.api.message.list = async (input) => {
      const data = [...snapshot];
      if (blockNextList) {
        blockNextList = false;
        await new Promise<void>((resolve) => {
          gate = resolve;
        });
      }
      return { data: input.order === "desc" ? data.toReversed() : data, cursor: {} };
    };

    const events: AgentStreamEvent[] = [];
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => events.push(event),
      reconcilePermissions: async () => {},
      deltaDebounceMs: 5,
    });
    try {
      // Initial sync establishes upsert, u2, and in-progress m2.
      await children.reconcile("session");

      // A stale reconcile fetches active={} and a stale [u1, m1] snapshot while m2 starts streaming live.
      running = false;
      snapshot = [u1, m1];
      blockNextList = true;
      const staleReconcile = children.reconcile("session");
      await expect.poll(() => gate !== null).toBe(true);

      children.enqueue({
        id: "s",
        created: 6,
        type: "session.text.started",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0 },
      });
      children.enqueue({
        id: "d1",
        created: 7,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0, delta: "Hello" },
      });

      gate!();
      await staleReconcile;

      // Subsequent delta must continue on the preserved V2Timeline without duplicating "Hello".
      running = true;
      snapshot = [u1, m1, u2, m2Full];
      children.enqueue({
        id: "d2",
        created: 8,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0, delta: " world" },
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      const m2Text = events
        .flatMap((event) =>
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "assistant_message" &&
          event.event.item.messageId === "m2"
            ? [event.event.item.text]
            : [],
        )
        .join("");
      expect(m2Text).toBe("Hello world");
    } finally {
      children.close();
    }
  });

  test("new child live deltas wait for upsert and user_message, then stream subsequent deltas without HTTP", async () => {
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "child",
      parentID: "session",
      time: { created: 1, updated: 5 },
    };
    const u1: SessionMessageInfo = {
      id: "u1",
      type: "user",
      text: "do the task",
      time: { created: 1 },
    };
    const m1: SessionMessageInfo = {
      id: "m1",
      type: "assistant",
      agent: "w",
      model: { providerID: "p", id: "m" },
      time: { created: 2 },
      content: [{ type: "text", text: "Hello" }],
    };
    let release: (() => void) | null = null;
    let activeCalls = 0;
    let getCalls = 0;
    let messageCalls = 0;
    harness.api.session.list = async () => ({ data: [], cursor: {} });
    harness.api.session.active = async () => {
      activeCalls += 1;
      if (activeCalls === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return { child: { type: "running" } };
    };
    harness.api.session.get = async () => {
      getCalls += 1;
      return child;
    };
    harness.api.message.list = async (input) => {
      messageCalls += 1;
      const data = [u1, m1];
      return { data: input.order === "desc" ? data.toReversed() : data, cursor: {} };
    };
    const events: AgentStreamEvent[] = [];
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => events.push(event),
      reconcilePermissions: async () => {},
      deltaDebounceMs: 10,
    });
    try {
      children.enqueue({
        id: "c",
        created: 1,
        type: "session.created",
        durable: { aggregateID: "child", seq: 1, version: 1 },
        data: {
          sessionID: "child",
          projectID: "project",
          location: child.location,
          parentID: "session",
          slug: "child",
          version: "2.4.2",
        },
      });
      await expect.poll(() => release !== null).toBe(true);
      children.enqueue({
        id: "s",
        created: 1,
        type: "session.text.started",
        data: { sessionID: "child", assistantMessageID: "m1", ordinal: 0 },
      });
      children.enqueue({
        id: "d1",
        created: 1,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "m1", ordinal: 0, delta: "Hello" },
      });
      // Nothing should be emitted before upsert and user_message arrive.
      expect(events).toEqual([]);

      release!();
      const eventOrder = () =>
        events.flatMap((event) =>
          event.type === "provider_subagent"
            ? [event.event.type === "timeline" ? event.event.item.type : event.event.type]
            : [],
        );
      await expect.poll(eventOrder).toEqual(["upsert", "user_message", "assistant_message"]);

      // Wait for any coalesced follow-up drain to settle, then verify further deltas need zero HTTP.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const activeBefore = activeCalls;
      const getBefore = getCalls;
      const messageBefore = messageCalls;

      for (const chunk of [" ", "world", "!"]) {
        children.enqueue({
          id: `d-${chunk}`,
          created: 2,
          type: "session.text.delta",
          data: { sessionID: "child", assistantMessageID: "m1", ordinal: 0, delta: chunk },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(activeCalls).toBe(activeBefore);
      expect(getCalls).toBe(getBefore);
      expect(messageCalls).toBe(messageBefore);
      const m1Text = events
        .flatMap((event) =>
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "assistant_message"
            ? [event.event.item.text]
            : [],
        )
        .join("");
      expect(m1Text).toBe("Hello world!");
    } finally {
      children.close();
    }
  });

  test("resumed child live deltas wait for the new turn's user_message, then stream without HTTP", async () => {
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "child",
      parentID: "session",
      time: { created: 1, updated: 3 },
    };
    const u1: SessionMessageInfo = { id: "u1", type: "user", text: "turn 1", time: { created: 1 } };
    const m1: SessionMessageInfo = {
      id: "m1",
      type: "assistant",
      agent: "w",
      model: { providerID: "p", id: "m" },
      time: { created: 2, completed: 3 },
      content: [{ type: "text", text: "first reply" }],
    };
    const u2: SessionMessageInfo = { id: "u2", type: "user", text: "turn 2", time: { created: 4 } };
    const m2: SessionMessageInfo = {
      id: "m2",
      type: "assistant",
      agent: "w",
      model: { providerID: "p", id: "m" },
      time: { created: 5 },
      content: [{ type: "text", text: "Sec" }],
    };

    let running = false;
    let snapshot: SessionMessageInfo[] = [u1, m1];
    let messageCalls = 0;
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.session.active = async () => (running ? { child: { type: "running" } } : {});
    harness.api.session.get = async () => child;
    harness.api.message.list = async (input) => {
      messageCalls += 1;
      const data = [...snapshot];
      return { data: input.order === "desc" ? data.toReversed() : data, cursor: {} };
    };

    const events: AgentStreamEvent[] = [];
    const children = new SessionChildren({
      client: () => harness.api,
      id: "session",
      emit: (event) => events.push(event),
      reconcilePermissions: async () => {},
      deltaDebounceMs: 10,
    });
    try {
      // Turn 1 settles completely.
      await children.reconcile("session");
      events.length = 0;

      // Turn 2 starts: snapshot lags slightly behind buffered deltas ("Sec" vs "Second").
      running = true;
      child.time = { created: 1, updated: 5 };
      snapshot = [u1, m1, u2, m2];
      children.enqueue({
        id: "s2",
        created: 5,
        type: "session.text.started",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0 },
      });
      children.enqueue({
        id: "d2a",
        created: 5,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0, delta: "Sec" },
      });
      children.enqueue({
        id: "d2b",
        created: 6,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0, delta: "ond" },
      });

      // Before the debounced snapshot sync runs, no assistant_message may overtake u2.
      expect(events).toEqual([]);

      const turn2Text = () =>
        events
          .flatMap((event) =>
            event.type === "provider_subagent" &&
            event.event.type === "timeline" &&
            event.event.item.type === "assistant_message"
              ? [event.event.item.text]
              : [],
          )
          .join("");
      await expect.poll(turn2Text).toBe("Second");

      const timelineOrder = events.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "timeline"
          ? [event.event.item.type]
          : [],
      );
      expect(timelineOrder[0]).toBe("user_message");
      expect(timelineOrder.slice(1).every((type) => type === "assistant_message")).toBe(true);

      // All subsequent deltas for m2 stream locally with zero additional HTTP calls.
      const callsAfterBootstrap = messageCalls;
      for (const chunk of [" ", "reply", "!"]) {
        children.enqueue({
          id: `d2-${chunk}`,
          created: 7,
          type: "session.text.delta",
          data: { sessionID: "child", assistantMessageID: "m2", ordinal: 0, delta: chunk },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(messageCalls).toBe(callsAfterBootstrap);
      expect(turn2Text()).toBe("Second reply!");
    } finally {
      children.close();
    }
  });
});

describe("OpenCode v2 children after a restart", () => {
  function workerReply(id: string, created: number, text: string): SessionMessageInfo {
    return {
      id,
      type: "assistant",
      agent: "worker",
      model: { providerID: "test", id: "model" },
      time: { created, completed: created },
      content: [{ type: "text", text }],
    };
  }

  /** One settled child, a store that outlives the session, and a record of message reads. */
  function restartFixture() {
    const harness = new V2Harness();
    const child: SessionInfo = {
      ...harness.info,
      id: "child",
      parentID: "session",
      outcome: "succeeded",
      time: { created: 1, updated: 300, idle: 300 },
    };
    const messages: SessionMessageInfo[] = [
      { id: "u1", type: "user", text: "Read the image", time: { created: 1 } },
      workerReply("a1", 2, "first answer"),
      { id: "u2", type: "user", text: "And the next one", time: { created: 3 } },
      workerReply("a2", 4, "second answer"),
    ];
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.session.get = async () => child;
    const reads: Array<{ order?: string; limit?: number; returned: number }> = [];
    harness.api.message.list = async (input) => {
      const offset = input.cursor ? Number(input.cursor) : 0;
      const ordered = input.order === "desc" ? messages.toReversed() : messages;
      const page = ordered.slice(offset, offset + (input.limit ?? 100));
      reads.push({ order: input.order, limit: input.limit, returned: page.length });
      const next = offset + page.length < ordered.length ? String(offset + page.length) : undefined;
      return { data: page, cursor: next ? { next } : {} };
    };
    const store = new ProviderSubagentStore(new AgentTimeline());
    const writes: Promise<unknown>[] = [];
    const open = (held?: Awaited<ReturnType<ProviderSubagentStore["held"]>>) =>
      new SessionChildren({
        client: () => harness.api,
        id: "session",
        held,
        emit: (event) => {
          if (event.type === "provider_subagent")
            writes.push(store.apply("parent", "opencode", event.event));
        },
        reconcilePermissions: async () => {},
      });
    const rows = async () => {
      await Promise.all(writes);
      return (await store.fetchTimeline("parent", "child")).rows;
    };
    /** Syncs the child once, as the daemon did before it stopped. */
    const recordBeforeRestart = async () => {
      const first = open();
      await first.reconcile("session");
      first.close();
      const recorded = await rows();
      reads.length = 0;
      return recorded;
    };
    return { child, messages, reads, store, open, rows, recordBeforeRestart };
  }

  test("continues a held child after a restart instead of replaying its history", async () => {
    const { reads, store, open, rows, recordBeforeRestart } = restartFixture();
    const recorded = await recordBeforeRestart();
    expect(recorded.map((row) => row.item.type)).toEqual([
      "user_message",
      "assistant_message",
      "user_message",
      "assistant_message",
    ]);

    const restarted = open(await store.held("parent"));
    try {
      await restarted.reconcile("session");
      expect(await rows()).toEqual(recorded);
      // One short page from the newest message back to the recorded one.
      expect(reads).toEqual([{ order: "desc", limit: 4, returned: 4 }]);
    } finally {
      restarted.close();
    }
  });

  test("appends only what a held child added while the daemon was stopped", async () => {
    const { child, messages, store, open, rows, recordBeforeRestart } = restartFixture();
    const recorded = await recordBeforeRestart();
    messages.push(
      { id: "u3", type: "user", text: "One more", time: { created: 5 } },
      workerReply("a3", 6, "third answer"),
    );
    child.time = { created: 1, updated: 400, idle: 400 };

    const restarted = open(await store.held("parent"));
    try {
      await restarted.reconcile("session");
      const after = await rows();
      expect(after.slice(0, recorded.length)).toEqual(recorded);
      expect(after.slice(recorded.length).map((row) => row.item)).toEqual([
        expect.objectContaining({ type: "user_message", messageId: "u3", text: "One more" }),
        expect.objectContaining({
          type: "assistant_message",
          messageId: "a3",
          text: "third answer",
        }),
      ]);
    } finally {
      restarted.close();
    }
  });

  test("still reads in full a child Paseo does not hold", async () => {
    const { reads, open, rows } = restartFixture();
    const children = open([]);
    try {
      await children.reconcile("session");
      expect(await rows()).toHaveLength(4);
      expect(reads).toEqual([{ order: "asc", limit: 100, returned: 4 }]);
    } finally {
      children.close();
    }
  });
});
