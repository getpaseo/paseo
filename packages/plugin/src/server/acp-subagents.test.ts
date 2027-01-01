import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import {
  runAcpProvider,
  type AcpStreamMessage,
  type AcpTransformer,
  type RunAcpProviderOptions,
} from "./acp.js";
import type { ProviderEvent, ProviderInput } from "./provider.js";

interface RequestMessage {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: unknown;
}

interface FakeAgentInstance {
  requests: RequestMessage[];
  notify(method: string, params?: unknown): void;
  request(method: string, params?: unknown): Promise<unknown>;
  respond(request: RequestMessage, result: unknown): void;
}

function createFakeAcpHarness(options?: {
  capabilities?: Record<string, unknown>;
  onRequest?: (instance: FakeAgentInstance, request: RequestMessage) => boolean | void;
}) {
  const instances: FakeAgentInstance[] = [];
  const connector = () => {
    let controller!: ReadableStreamDefaultController<AcpStreamMessage>;
    let seq = 0;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: unknown) => void }
    >();
    const instance: FakeAgentInstance = {
      requests: [],
      notify: (method, params) => controller.enqueue({ jsonrpc: "2.0", method, params }),
      request: (method, params) => {
        const promise = new Promise<unknown>((resolve, reject) => {
          seq += 1;
          pending.set(seq, { resolve, reject });
          controller.enqueue({ jsonrpc: "2.0", id: seq, method, params });
        });
        promise.catch(() => undefined);
        return promise;
      },
      respond: (request, result) => controller.enqueue({ jsonrpc: "2.0", id: request.id, result }),
    };
    instances.push(instance);

    return {
      readable: new ReadableStream<AcpStreamMessage>({
        start(c) {
          controller = c;
        },
      }),
      writable: new WritableStream<AcpStreamMessage>({
        write(message) {
          if (!("method" in message)) {
            const waiter = pending.get(Number(message.id));
            if (waiter) {
              pending.delete(Number(message.id));
              if ("error" in message && message.error) waiter.reject(message.error);
              else waiter.resolve("result" in message ? message.result : undefined);
            }
            return;
          }
          if (!("id" in message) || message.id === null || message.id === undefined) return;
          const req = message as RequestMessage;
          instance.requests.push(req);
          if (options?.onRequest?.(instance, req)) return;
          if (req.method === "initialize") {
            instance.respond(req, {
              protocolVersion: PROTOCOL_VERSION,
              agentCapabilities: options?.capabilities ?? {},
            });
          } else if (req.method === "session/new") {
            instance.respond(req, { sessionId: "native-root" });
          } else if (req.method === "session/load") {
            instance.respond(req, {});
          } else if (req.method === "session/close") {
            instance.respond(req, {});
          } else if (req.method === "session/prompt") {
            instance.respond(req, { stopReason: "end_turn" });
          }
        },
      }),
    };
  };
  return { instances, connector };
}

function childIdFor(
  events: readonly ProviderEvent[],
  rootSessionId: string,
  nativeChildId: string,
): string {
  const openedChild = events.find(
    (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
      e.type === "session.opened" &&
      e.parentSessionId === rootSessionId &&
      e.sessionId.endsWith(`,${JSON.stringify(nativeChildId)}]`),
  );
  if (openedChild) return openedChild.sessionId;
  const rootOpened = events.find(
    (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
      e.type === "session.opened" && e.sessionId === rootSessionId,
  );
  const data = rootOpened?.persistence?.data as { sessionId?: string } | undefined;
  const scope =
    rootOpened?.capabilities.includes("session.persistence") && data?.sessionId
      ? data.sessionId
      : rootSessionId;
  return JSON.stringify([scope, nativeChildId]);
}

async function waitForEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
): Promise<ProviderEvent> {
  await expect.poll(() => events.find(predicate)).toBeDefined();
  return events.find(predicate)!;
}

function openSessionInput(
  overrides: Partial<Extract<ProviderInput, { type: "session.open" }>> = {},
): Extract<ProviderInput, { type: "session.open" }> {
  return {
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-root",
    history: "replay",
    config: {
      cwd: "/repo",
      env: {},
      mcpServers: {},
      settings: {},
      persist: true,
    },
    ...overrides,
  };
}

function holdPromptHandler(onHold: (req: RequestMessage) => void) {
  return (_instance: FakeAgentInstance, req: RequestMessage) => {
    if (req.method !== "session/prompt") return false;
    onHold(req);
    return true;
  };
}

function closedSchemaAgentHandler(onPrompt: () => void) {
  return (instance: FakeAgentInstance, req: RequestMessage) => {
    if (req.method === "initialize") {
      const params = req.params as { protocolVersion: number };
      instance.respond(req, { protocolVersion: params.protocolVersion });
      return true;
    }
    if (req.method === "session/prompt") {
      onPrompt();
      instance.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok" },
        },
      });
      instance.respond(req, { stopReason: "end_turn" });
      return true;
    }
    return false;
  };
}

function replayChildLoadHandler(
  updates: Array<{ sessionId: string; update: Record<string, unknown> }>,
) {
  return (instance: FakeAgentInstance, req: RequestMessage) => {
    if (req.method !== "session/load") return false;
    for (const payload of updates) {
      instance.notify("session/update", payload);
    }
    instance.respond(req, {});
    return true;
  };
}

describe("ACP v1 native subagents (plugin adapter)", () => {
  it("negotiates session.subsession and advertises clientCapabilities.subagents when host offers it", async () => {
    const harness = createFakeAcpHarness();
    const provider = runAcpProvider({
      id: "acp-subagents",
      label: "ACP Subagents",
      connector: harness.connector,
    });

    const withSubsession = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.subsession"],
    });
    try {
      expect(withSubsession.capabilities).toContain("session.subsession");
      const initReq = harness.instances[0]!.requests.find((r) => r.method === "initialize");
      expect(
        (initReq?.params as { clientCapabilities?: Record<string, unknown> })?.clientCapabilities,
      ).toMatchObject({
        elicitation: { form: {} },
        subagents: {},
      });
    } finally {
      await withSubsession.close();
    }

    // Without host session.subsession capability, clientCapabilities.subagents is not advertised.
    const withoutSubsession = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "permission"],
    });
    try {
      expect(withoutSubsession.capabilities).not.toContain("session.subsession");
      const initReq = harness.instances[1]!.requests.find((r) => r.method === "initialize");
      expect(
        (initReq?.params as { clientCapabilities?: Record<string, unknown> })?.clientCapabilities,
      ).not.toHaveProperty("subagents");
    } finally {
      await withoutSubsession.close();
    }
  });

  it("initializes and runs turns cleanly against a closed-schema agent that ignores clientCapabilities.subagents", async () => {
    let promptCount = 0;
    const harness = createFakeAcpHarness({
      onRequest: closedSchemaAgentHandler(() => {
        promptCount += 1;
      }),
    });
    const connection = await runAcpProvider({
      id: "closed-schema",
      label: "Closed Schema",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openSessionInput());
      await waitForEvent(events, (e) => e.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-root",
        prompt: {
          clientMessageId: "m-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hi" }] },
        },
      });
      await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "paseo-root" && e.state === "completed",
      );
      expect(promptCount).toBe(1);
    } finally {
      await connection.close();
    }
  });

  it("routes live subagent_update, nested grandchildren, session_message, child timelines, and session tool-call links without polluting parent state", async () => {
    let heldPrompt: RequestMessage | null = null;
    const harness = createFakeAcpHarness({
      onRequest: holdPromptHandler((req) => {
        heldPrompt = req;
      }),
    });
    const connection = await runAcpProvider({
      id: "acp-live",
      label: "ACP Live",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(openSessionInput());
      await waitForEvent(events, (e) => e.type === "session.ready");
      const agent = harness.instances[1]!;

      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-root",
        prompt: {
          clientMessageId: "m-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Investigate" }] },
        },
      });
      await expect.poll(() => heldPrompt).not.toBeNull();

      // 1. Parent announces child (no state yet) -> session.opened + non-running initial turn state.
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Test investigator",
          description: "Finds failing test",
          cwd: "/repo/wt-child",
        },
      });
      // 2. Parent tool call references child-1 via `session` content.
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Delegate investigation",
          status: "in_progress",
          content: [{ type: "session", sessionId: "child-1" }],
        },
      });
      // 3. Incoming session_message on child + state transitions to running.
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "session_message",
          messageId: "sm-1",
          senderSessionId: "native-root",
          recipientSessionId: "child-1",
          content: [{ type: "text", text: "Check Windows CI failure" }],
        },
      });
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "running" },
        },
      });
      // 4. Child emits thought, message, tool_call (same toolCallId "call-1" as parent!), plan, and noise (usage/commands) that MUST NOT pollute parent.
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Reading logs" },
        },
      });
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Root cause found" },
        },
      });
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Read log file",
          kind: "read",
          status: "completed",
          locations: [{ path: "/repo/wt-child/test.log" }],
        },
      });
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Inspect logs", priority: "high", status: "completed" }],
        },
      });
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "usage_update",
          used: 99999,
          size: 100000,
        },
      });
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "child-only", description: "Must not leak" }],
        },
      });

      // 5. Nested grandchild announced under child-1, fails with error.
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "grand-1",
          title: "Log parser",
          state: { state: "running" },
        },
      });
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "grand-1",
          state: {
            state: "idle",
            stopReason: "error",
            error: { code: -32000, message: "Log missing" },
          },
        },
      });
      // 6. Child finishes cleanly.
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "idle", stopReason: "end_turn" },
        },
      });

      agent.respond(heldPrompt!, { stopReason: "end_turn" });
      await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "paseo-root" && e.state === "completed",
      );

      const child1Id = childIdFor(events, "paseo-root", "child-1");
      const grand1Id = childIdFor(events, "paseo-root", "grand-1");

      // Verify child and nested grandchild opened under correct parents with scoped IDs.
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          sessionId: child1Id,
          parentSessionId: "paseo-root",
          restoration: "parent",
          title: "Test investigator",
          description: "Finds failing test",
          cwd: "/repo/wt-child",
          capabilities: expect.arrayContaining(["session.subsession"]),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          sessionId: grand1Id,
          parentSessionId: child1Id,
          restoration: "parent",
          title: "Log parser",
          cwd: "/repo/wt-child",
        }),
      );

      // Verify parent tool_call got sub_agent detail pointing at the scoped child ID and was not overwritten by child's call-1.
      const parentTool = events.find(
        (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
          e.type === "timeline.item" &&
          e.sessionId === "paseo-root" &&
          e.item.type === "tool_call" &&
          e.item.callId === "call-1",
      );
      expect(parentTool?.item).toMatchObject({
        type: "tool_call",
        detail: {
          type: "sub_agent",
          subAgentType: "Test investigator",
          description: "Finds failing test",
          childSessionId: child1Id,
          log: "",
        },
      });

      // Verify child timeline contains incoming user_message, reasoning, assistant_message, read tool_call, and todo plan.
      const childItems = events
        .filter(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" && e.sessionId === child1Id,
        )
        .map((e) => e.item);
      expect(childItems).toContainEqual(
        expect.objectContaining({ type: "user_message", text: "Check Windows CI failure" }),
      );
      expect(childItems).toContainEqual(
        expect.objectContaining({ type: "reasoning", text: "Reading logs" }),
      );
      expect(childItems).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "Root cause found" }),
      );
      expect(childItems).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          callId: "call-1",
          detail: expect.objectContaining({ type: "read", filePath: "/repo/wt-child/test.log" }),
        }),
      );
      expect(childItems).toContainEqual(
        expect.objectContaining({
          type: "todo",
          items: [expect.objectContaining({ text: "Inspect logs", completed: true })],
        }),
      );

      // Verify grandchild failure emitted failed turn + error timeline item.
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.turn",
          sessionId: grand1Id,
          state: "failed",
          error: { message: "Log missing" },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: grand1Id,
          item: expect.objectContaining({ type: "error", message: "Log missing" }),
        }),
      );

      // Verify child usage and commands did NOT leak onto parent.
      expect(events.some((e) => e.type === "session.usage")).toBe(false);
      expect(events.some((e) => e.type === "session.commands")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("routes child permissions without colliding on toolCallId, survives parent turn end, and cancels on child cancel or unknown session", async () => {
    let heldPrompt: RequestMessage | null = null;
    const harness = createFakeAcpHarness({
      onRequest: holdPromptHandler((req) => {
        heldPrompt = req;
      }),
    });
    const connection = await runAcpProvider({
      id: "acp-perms",
      label: "ACP Perms",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(openSessionInput());
      await waitForEvent(events, (e) => e.type === "session.ready");
      const agent = harness.instances[1]!;

      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-root",
        prompt: {
          clientMessageId: "m-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Run" }] },
        },
      });
      await expect.poll(() => heldPrompt).not.toBeNull();

      // Unknown session permission must immediately return cancelled (never hang).
      const unknownPerm = await agent.request("session/request_permission", {
        sessionId: "unknown-session",
        toolCall: { toolCallId: "call-x", title: "Mystery" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      expect(unknownPerm).toEqual({ outcome: { outcome: "cancelled" } });

      // Announce child and create same toolCallId "call-1" in both parent and child.
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Runner",
          state: { state: "running" },
        },
      });
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Parent shell",
          kind: "execute",
          status: "pending",
          rawInput: { command: "echo parent" },
        },
      });
      agent.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Child shell",
          kind: "execute",
          status: "pending",
          rawInput: { command: "echo child" },
        },
      });

      // Child asks permission for its call-1.
      const childPermPromise = agent.request("session/request_permission", {
        sessionId: "child-1",
        toolCall: { toolCallId: "call-1" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });

      const permEvent = (await waitForEvent(
        events,
        (e) => e.type === "session.permission",
      )) as Extract<ProviderEvent, { type: "session.permission" }>;

      // Permission detail must reflect child's call-1 (echo child), not parent's (echo parent).
      expect(permEvent.request.detail).toMatchObject({ type: "shell", command: "echo child" });
      expect(permEvent.request.id).toContain("child-1");

      // Parent's prompt finishes while child keeps running; child permission must remain open!
      agent.respond(heldPrompt!, { stopReason: "end_turn" });
      await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "paseo-root" && e.state === "completed",
      );

      // User answers the child permission after parent turn ended.
      await connection.send({
        type: "session.permission",
        sessionId: "paseo-root",
        permissionId: permEvent.request.id,
        response: { behavior: "allow", selectedActionId: "allow-once" },
      });
      expect(await childPermPromise).toEqual({
        outcome: { outcome: "selected", optionId: "allow-once" },
      });

      // Second child permission is canceled cleanly when child reports idle/cancelled.
      const secondPermPromise = agent.request("session/request_permission", {
        sessionId: "child-1",
        toolCall: { toolCallId: "call-2", title: "Second" },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      });
      await waitForEvent(
        events,
        (e) => e.type === "session.permission" && e.request.id.includes("call-2"),
      );
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "idle", stopReason: "cancelled" },
        },
      });
      expect(await secondPermPromise).toEqual({ outcome: { outcome: "cancelled" } });
    } finally {
      await connection.close();
    }
  });

  it("replays children in order after root session.opened on session/load and keeps replayed running children non-running", async () => {
    const harness = createFakeAcpHarness({
      capabilities: { loadSession: true },
      onRequest: replayChildLoadHandler([
        {
          sessionId: "native-root",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "child-hist",
            title: "Historical worker",
            state: { state: "running" },
          },
        },
        {
          sessionId: "child-hist",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Historical output" },
          },
        },
      ]),
    });
    const connection = await runAcpProvider({
      id: "acp-replay",
      label: "ACP Replay",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(
        openSessionInput({
          persistence: { version: 1, data: { sessionId: "native-root" } },
          history: "replay",
        }),
      );
      await waitForEvent(events, (e) => e.type === "session.ready");

      const childHistId = childIdFor(events, "paseo-root", "child-hist");
      const rootOpenedIdx = events.findIndex(
        (e) => e.type === "session.opened" && e.sessionId === "paseo-root",
      );
      const childOpenedIdx = events.findIndex(
        (e) => e.type === "session.opened" && e.sessionId === childHistId,
      );
      const childMsgIdx = events.findIndex(
        (e) => e.type === "timeline.item" && e.sessionId === childHistId,
      );
      expect(rootOpenedIdx).toBeGreaterThanOrEqual(0);
      expect(childOpenedIdx).toBeGreaterThan(rootOpenedIdx);
      expect(childMsgIdx).toBeGreaterThan(childOpenedIdx);

      // Replayed running child must NOT remain running.
      const childTurns = events.filter(
        (e): e is Extract<ProviderEvent, { type: "session.turn" }> =>
          e.type === "session.turn" && e.sessionId === childHistId,
      );
      expect(childTurns.at(-1)?.state).toBe("completed");
    } finally {
      await connection.close();
    }
  });

  it("registers child associations during history: skip without replaying duplicate historical rows", async () => {
    const harness = createFakeAcpHarness({
      capabilities: { loadSession: true },
      onRequest: replayChildLoadHandler([
        {
          sessionId: "native-root",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "child-skip",
            title: "Skipped worker",
          },
        },
        {
          sessionId: "child-skip",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Old message" },
          },
        },
      ]),
    });
    const connection = await runAcpProvider({
      id: "acp-skip",
      label: "ACP Skip",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(
        openSessionInput({
          persistence: { version: 1, data: { sessionId: "native-root" } },
          history: "skip",
        }),
      );
      await waitForEvent(events, (e) => e.type === "session.ready");

      const childSkipId = childIdFor(events, "paseo-root", "child-skip");
      // Old message was suppressed during skip.
      expect(
        events.some(
          (e) =>
            e.type === "timeline.item" &&
            e.sessionId === childSkipId &&
            e.item.type === "assistant_message" &&
            e.item.text.includes("Old message"),
        ),
      ).toBe(false);

      // Subsequent live update on child-skip still routes because the association was registered!
      const agent = harness.instances[1]!;
      agent.notify("session/update", {
        sessionId: "child-skip",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Fresh live output" },
        },
      });
      await waitForEvent(
        events,
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === childSkipId &&
          e.item.type === "assistant_message" &&
          e.item.text === "Fresh live output",
      );
    } finally {
      await connection.close();
    }
  });

  it("coexists cleanly with createSessionObserver without duplicate session.opened events", async () => {
    const observedNotifications: string[] = [];
    const transformer: AcpTransformer = {
      createSessionObserver(context) {
        return {
          onNotification(notification) {
            observedNotifications.push(notification.method);
            const params = notification.params as {
              sessionId?: string;
              update?: { sessionUpdate?: string; sessionId?: string };
            } | null;
            if (params?.update?.sessionUpdate === "subagent_update" && params.update.sessionId) {
              // Simulate an observer trying to open the same scoped child session id.
              context.emit({
                type: "session.opened",
                sessionId: childIdFor(events, context.sessionId, params.update.sessionId),
                parentSessionId: context.sessionId,
                capabilities: ["session.subsession"],
                restoration: "parent",
                title: "Observer copy",
                cwd: context.cwd,
              });
            }
          },
        };
      },
    };
    const harness = createFakeAcpHarness();
    const providerOptions: RunAcpProviderOptions = {
      id: "acp-coexist",
      label: "ACP Coexist",
      connector: harness.connector,
      transformers: [transformer],
    };
    const connection = await runAcpProvider(providerOptions).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(openSessionInput());
      await waitForEvent(events, (e) => e.type === "session.ready");
      const agent = harness.instances[1]!;

      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-dup",
          title: "Native child",
        },
      });
      agent.notify("session/update", {
        sessionId: "child-dup",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Native child reply" },
        },
      });
      const childDupId = childIdFor(events, "paseo-root", "child-dup");
      // Waiting for the native child's timeline event proves native child routing ran after
      // the observer notification and processed both updates in order.
      await waitForEvent(
        events,
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === childDupId &&
          e.item.type === "assistant_message" &&
          e.item.text === "Native child reply",
      );

      const opens = events.filter((e) => e.type === "session.opened" && e.sessionId === childDupId);
      expect(opens).toHaveLength(1);
      expect(observedNotifications).toContain("session/update");
    } finally {
      await connection.close();
    }
  });

  it("assembles streamed session_message_chunk and routes child form elicitations cleanly", async () => {
    const harness = createFakeAcpHarness();
    const connection = await runAcpProvider({
      id: "acp-elicit-child",
      label: "ACP Child Elicit",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(openSessionInput());
      await waitForEvent(events, (e) => e.type === "session.ready");
      const agent = harness.instances[1]!;

      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-e",
          title: "Form worker",
          state: { state: "running" },
        },
      });
      // Streamed incoming session_message_chunk flushed on subsequent assistant_message.
      agent.notify("session/update", {
        sessionId: "child-e",
        update: {
          sessionUpdate: "session_message",
          messageId: "sm-stream",
          senderSessionId: "native-root",
          recipientSessionId: "child-e",
        },
      });
      agent.notify("session/update", {
        sessionId: "child-e",
        update: {
          sessionUpdate: "session_message_chunk",
          messageId: "sm-stream",
          content: { type: "text", text: "Hello " },
        },
      });
      agent.notify("session/update", {
        sessionId: "child-e",
        update: {
          sessionUpdate: "session_message_chunk",
          messageId: "sm-stream",
          content: { type: "text", text: "child!" },
        },
      });
      agent.notify("session/update", {
        sessionId: "child-e",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Ready" },
        },
      });

      const childEId = childIdFor(events, "paseo-root", "child-e");
      await waitForEvent(
        events,
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === childEId &&
          e.item.type === "user_message" &&
          e.item.text === "Hello child!",
      );

      // Unknown session elicitation declines immediately.
      const unknownElicit = await agent.request("elicitation/create", {
        mode: "form",
        sessionId: "unknown-child",
        message: "Pick one",
        requestedSchema: {
          type: "object",
          properties: { choice: { type: "string" } },
          required: ["choice"],
        },
      });
      expect(unknownElicit).toEqual({ action: "decline" });

      // Child form elicitation routes even with no active parent prompt turn!
      const childElicitPromise = agent.request("elicitation/create", {
        mode: "form",
        sessionId: "child-e",
        message: "Provide token",
        requestedSchema: {
          type: "object",
          properties: { answer: { type: "string", enum: ["yes", "no"] } },
          required: ["answer"],
        },
      });
      const permEvent = (await waitForEvent(
        events,
        (e) => e.type === "session.permission",
      )) as Extract<ProviderEvent, { type: "session.permission" }>;
      expect(permEvent.request.id).toContain("child-e");
      await connection.send({
        type: "session.permission",
        sessionId: "paseo-root",
        permissionId: permEvent.request.id,
        response: { behavior: "allow", updatedInput: { answers: { answer: "yes" } } },
      });
      expect(await childElicitPromise).toEqual({ action: "accept", content: { answer: "yes" } });
    } finally {
      await connection.close();
    }
  });

  it("keeps concurrent root and child permissions disjoint even when session and tool IDs share colons", async () => {
    let heldPrompt: RequestMessage | null = null;
    const harness = createFakeAcpHarness({
      onRequest: holdPromptHandler((req) => {
        heldPrompt = req;
      }),
    });
    const connection = await runAcpProvider({
      id: "acp-disjoint-perms",
      label: "ACP Disjoint Perms",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(openSessionInput());
      await waitForEvent(events, (e) => e.type === "session.ready");
      const agent = harness.instances[1]!;

      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-root",
        prompt: {
          clientMessageId: "m-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect.poll(() => heldPrompt).not.toBeNull();

      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "worker",
          title: "Worker",
          state: { state: "running" },
        },
      });

      // Root toolCallId `worker:read` and child `worker` toolCallId `read` pending simultaneously.
      const rootPerm = agent.request("session/request_permission", {
        sessionId: "native-root",
        toolCall: { toolCallId: "worker:read", title: "Root read" },
        options: [{ optionId: "allow-root", name: "Allow root", kind: "allow_once" }],
      });
      const childPerm = agent.request("session/request_permission", {
        sessionId: "worker",
        toolCall: { toolCallId: "read", title: "Child read" },
        options: [{ optionId: "allow-child", name: "Allow child", kind: "allow_once" }],
      });

      const countPermissions = () => events.filter((e) => e.type === "session.permission").length;
      await expect.poll(countPermissions).toBe(2);

      const permEvents = events.filter(
        (e): e is Extract<ProviderEvent, { type: "session.permission" }> =>
          e.type === "session.permission",
      );
      const rootEvent = permEvents.find((e) => e.request.title === "Root read")!;
      const childEvent = permEvents.find((e) => e.request.title === "Child read")!;
      expect(rootEvent.request.id).not.toBe(childEvent.request.id);

      await connection.send({
        type: "session.permission",
        sessionId: "paseo-root",
        permissionId: rootEvent.request.id,
        response: { behavior: "allow", selectedActionId: "allow-root" },
      });
      await connection.send({
        type: "session.permission",
        sessionId: "paseo-root",
        permissionId: childEvent.request.id,
        response: { behavior: "allow", selectedActionId: "allow-child" },
      });

      expect(await rootPerm).toEqual({
        outcome: { outcome: "selected", optionId: "allow-root" },
      });
      expect(await childPerm).toEqual({
        outcome: { outcome: "selected", optionId: "allow-child" },
      });
      agent.respond(heldPrompt!, { stopReason: "end_turn" });
    } finally {
      await connection.close();
    }
  });

  it("assigns distinct assistant message IDs to ID-less child replies across separate turns", async () => {
    const harness = createFakeAcpHarness();
    const connection = await runAcpProvider({
      id: "acp-child-turns",
      label: "ACP Child Turns",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(openSessionInput());
      await waitForEvent(events, (e) => e.type === "session.ready");
      const agent = harness.instances[1]!;

      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-reuse",
          title: "Reusable worker",
          state: { state: "running" },
        },
      });
      agent.notify("session/update", {
        sessionId: "child-reuse",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "First reply" },
        },
      });
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-reuse",
          state: { state: "idle", stopReason: "end_turn" },
        },
      });
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-reuse",
          state: { state: "running" },
        },
      });
      agent.notify("session/update", {
        sessionId: "child-reuse",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Second reply" },
        },
      });
      agent.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-reuse",
          state: { state: "idle", stopReason: "end_turn" },
        },
      });

      const childReuseId = childIdFor(events, "paseo-root", "child-reuse");
      await waitForEvent(
        events,
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === childReuseId &&
          e.item.type === "assistant_message" &&
          e.item.text === "Second reply",
      );

      const replies = events
        .filter(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" &&
            e.sessionId === childReuseId &&
            e.item.type === "assistant_message",
        )
        .map((e) => e.item as Extract<typeof e.item, { type: "assistant_message" }>);

      expect(replies).toHaveLength(2);
      expect(replies[0]?.text).toBe("First reply");
      expect(replies[1]?.text).toBe("Second reply");
      expect(replies[0]?.id).not.toBe(replies[1]?.id);
    } finally {
      await connection.close();
    }
  });

  it("scopes child session IDs uniquely per root even when native sessionIds match, buffers child user_message_chunk, and terminalizes open tools on child cancel", async () => {
    const harness = createFakeAcpHarness();
    const connection = await runAcpProvider({
      id: "acp-multi-root",
      label: "ACP Multi Root",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(openSessionInput({ requestId: "open-1", sessionId: "root-a" }));
      await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root-a");
      await connection.send(openSessionInput({ requestId: "open-2", sessionId: "root-b" }));
      await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root-b");

      const agentA = harness.instances[1]!;
      const agentB = harness.instances[2]!;
      // Root persistence stays strictly { sessionId } so session/list handles match without drift.
      const rootAOpened = events.find(
        (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
          e.type === "session.opened" && e.sessionId === "root-a",
      );
      expect(rootAOpened?.persistence).toEqual({
        version: 1,
        data: { sessionId: "native-root" },
      });

      // Both ACP processes return identical "native-root" and announce "child-1"; child scopes stay disjoint.
      agentA.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Child A",
          state: { state: "running" },
        },
      });
      agentB.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Child B",
          state: { state: "running" },
        },
      });

      // Stream user_message_chunk in two chunks and an open tool call, then cancel child A.
      agentA.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "u-1",
          content: { type: "text", text: "Part 1 " },
        },
      });
      agentA.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "u-1",
          content: { type: "text", text: "Part 2" },
        },
      });
      agentA.notify("session/update", {
        sessionId: "child-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t-open",
          title: "Running tool",
          status: "in_progress",
        },
      });
      agentA.notify("session/update", {
        sessionId: "native-root",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "idle", stopReason: "cancelled" },
        },
      });

      const childAOpened = (await waitForEvent(
        events,
        (e) => e.type === "session.opened" && e.parentSessionId === "root-a",
      )) as Extract<ProviderEvent, { type: "session.opened" }>;
      const childBOpened = (await waitForEvent(
        events,
        (e) => e.type === "session.opened" && e.parentSessionId === "root-b",
      )) as Extract<ProviderEvent, { type: "session.opened" }>;
      const childAId = childAOpened.sessionId;
      const childBId = childBOpened.sessionId;
      expect(childAId).not.toBe(childBId);

      await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === childAId && e.state === "canceled",
      );

      // Buffered user_message_chunk emitted exactly once.
      const userMsgs = events.filter(
        (e) =>
          e.type === "timeline.item" && e.sessionId === childAId && e.item.type === "user_message",
      );
      expect(userMsgs).toHaveLength(1);
      expect(userMsgs[0]).toMatchObject({ item: { text: "Part 1 Part 2" } });

      // Open child tool call was terminalized as canceled when child stopped.
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: childAId,
          item: expect.objectContaining({
            type: "tool_call",
            callId: "t-open",
            status: "canceled",
          }),
        }),
      );
    } finally {
      await connection.close();
    }
  });

  it("handles session_message replacements and clears without concatenating old and new text", async () => {
    const harness = createFakeAcpHarness({
      capabilities: { loadSession: true },
      onRequest: handleSessionMessageReplacementRequest,
    });

    const connection = await runAcpProvider({
      id: "fake-acp-repl",
      label: "Fake ACP Repl",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(
        openSessionInput({
          persistence: { version: 1, data: { sessionId: "native-root" } },
          history: "replay",
        }),
      );
      await waitForEvent(events, (e) => e.type === "session.ready");

      const childRId = childIdFor(events, "paseo-root", "child-r");
      // Replayed child dropped Draft and cleared Temp before emitting.
      const replayedAssistant = events
        .filter(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" &&
            e.sessionId === childRId &&
            e.item.type === "assistant_message",
        )
        .map((e) => (e.item.type === "assistant_message" ? e.item.text : ""));
      expect(replayedAssistant).toEqual(["Final"]);

      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-root",
        prompt: {
          clientMessageId: "m-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "paseo-root" && e.state === "completed",
      );

      const childLiveId = childIdFor(events, "paseo-root", "child-live");
      // Live replacement bumped both item.id and messageId so plugin-provider never merges Draft+Final.
      const liveItems = events
        .filter(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" &&
            e.sessionId === childLiveId &&
            e.item.type === "assistant_message",
        )
        .map((e) =>
          e.item.type === "assistant_message"
            ? { id: e.item.id, messageId: e.item.messageId, text: e.item.text }
            : null,
        );
      expect(liveItems).toEqual([
        { id: JSON.stringify(["session_message", "m-live"]), messageId: "m-live", text: "Draft" },
        {
          id: JSON.stringify(["session_message", "m-live#1"]),
          messageId: "m-live#1",
          text: "Final",
        },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("keeps plain childSessionId for early tool refs, separates replayed ID-less turns, and orders incoming before outgoing chunks", async () => {
    const harness = createFakeAcpHarness({
      capabilities: { loadSession: true },
      onRequest: handleReplayTurnsAndEarlyRefRequest,
    });

    const connection = await runAcpProvider({
      id: "fake-acp-order",
      label: "Fake ACP Order",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(
        openSessionInput({
          persistence: { version: 1, data: { sessionId: "native-root" } },
          history: "replay",
        }),
      );
      await waitForEvent(events, (e) => e.type === "session.ready");

      const childTurnsId = childIdFor(events, "paseo-root", "child-turns");

      // Repeated running update keeps Reply A on one ID; idle->running starts a distinct ID for Reply B.
      const replayedReplies = events
        .filter(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" &&
            e.sessionId === childTurnsId &&
            e.item.type === "assistant_message",
        )
        .map((e) =>
          e.item.type === "assistant_message" ? { id: e.item.id, text: e.item.text } : null,
        );
      const finalById = new Map<string, string>();
      for (const reply of replayedReplies) {
        if (reply) finalById.set(reply.id, reply.text);
      }
      expect([...finalById.values()]).toEqual(["Reply A", "Reply B"]);
      expect(finalById.size).toBe(2);

      const replayedChildTurns = events.filter(
        (e) => e.type === "session.turn" && e.sessionId === childTurnsId,
      );
      expect(replayedChildTurns.at(-1)).toMatchObject({ state: "completed" });

      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-root",
        prompt: {
          clientMessageId: "m-order",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "paseo-root" && e.state === "completed",
      );

      const childEarlyId = childIdFor(events, "paseo-root", "child-early");
      // Early session tool call before subagent_update carries the exact scoped ID matching session.opened.
      const earlyTool = events.find(
        (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
          e.type === "timeline.item" &&
          e.sessionId === "paseo-root" &&
          e.item.type === "tool_call" &&
          e.item.callId === "call-early",
      );
      expect(earlyTool?.item).toMatchObject({
        type: "tool_call",
        detail: { type: "sub_agent", childSessionId: childEarlyId },
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          sessionId: childEarlyId,
          toolCallId: "call-early",
        }),
      );

      // Incoming prompt chunk flushes BEFORE outgoing reply chunk when both headers were pre-established.
      const childOrder = events
        .filter(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" &&
            e.sessionId === childEarlyId &&
            (e.item.type === "user_message" || e.item.type === "assistant_message"),
        )
        .map((e) => ({
          type: e.item.type,
          text: "text" in e.item ? e.item.text : "",
        }));
      expect(childOrder).toEqual([
        { type: "user_message", text: "Prompt first" },
        { type: "assistant_message", text: "Reply second" },
      ]);
    } finally {
      await connection.close();
    }
  });
});

function handleReplayTurnsAndEarlyRefRequest(
  agent: FakeAgentInstance,
  request: RequestMessage,
): boolean | void {
  if (request.method === "session/load") {
    const { sessionId } = request.params as { sessionId: string };
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-turns",
        title: "Multi-turn replay",
        state: { state: "running" },
      },
    });
    agent.notify("session/update", {
      sessionId: "child-turns",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Reply " },
      },
    });
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-turns",
        title: "Multi-turn replay (updated)",
        state: { state: "running" },
      },
    });
    agent.notify("session/update", {
      sessionId: "child-turns",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "A" },
      },
    });
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-turns",
        state: { state: "idle", stopReason: "end_turn" },
      },
    });
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-turns",
        state: { state: "running" },
      },
    });
    agent.notify("session/update", {
      sessionId: "child-turns",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Reply B" },
      },
    });
    agent.respond(request, {});
    return true;
  }
  if (request.method === "session/prompt") {
    const { sessionId } = request.params as { sessionId: string };
    // Tool call references child-early BEFORE subagent_update arrives.
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-early",
        title: "Delegate early",
        status: "in_progress",
        content: [{ type: "session", sessionId: "child-early" }],
      },
    });
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-early",
        title: "Early worker",
        state: { state: "running" },
      },
    });
    // Establish both incoming and outgoing headers before streaming chunks.
    agent.notify("session/update", {
      sessionId: "child-early",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-in",
        senderSessionId: sessionId,
        recipientSessionId: "child-early",
      },
    });
    agent.notify("session/update", {
      sessionId: "child-early",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-out",
        senderSessionId: "child-early",
        recipientSessionId: sessionId,
      },
    });
    agent.notify("session/update", {
      sessionId: "child-early",
      update: {
        sessionUpdate: "session_message_chunk",
        messageId: "m-in",
        content: { type: "text", text: "Prompt first" },
      },
    });
    agent.notify("session/update", {
      sessionId: "child-early",
      update: {
        sessionUpdate: "session_message_chunk",
        messageId: "m-out",
        content: { type: "text", text: "Reply second" },
      },
    });
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-early",
        state: { state: "idle", stopReason: "end_turn" },
      },
    });
    agent.respond(request, { stopReason: "end_turn" });
    return true;
  }
}

function handleSessionMessageReplacementRequest(
  agent: FakeAgentInstance,
  request: RequestMessage,
): boolean | void {
  if (request.method === "session/load") {
    const { sessionId } = request.params as { sessionId: string };
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-r",
        title: "Replay child",
        state: { state: "idle", stopReason: "end_turn" },
      },
    });
    agent.notify("session/update", {
      sessionId: "child-r",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-repl",
        senderSessionId: "child-r",
        recipientSessionId: sessionId,
        content: [{ type: "text", text: "Draft" }],
      },
    });
    agent.notify("session/update", {
      sessionId: "child-r",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-repl",
        content: [{ type: "text", text: "Final" }],
      },
    });
    agent.notify("session/update", {
      sessionId: "child-r",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-clr",
        senderSessionId: "child-r",
        recipientSessionId: sessionId,
        content: [{ type: "text", text: "Temp" }],
      },
    });
    agent.notify("session/update", {
      sessionId: "child-r",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-clr",
        content: [],
      },
    });
    agent.respond(request, {});
    return true;
  }
  if (request.method === "session/prompt") {
    const { sessionId } = request.params as { sessionId: string };
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-live",
        title: "Live child",
        state: { state: "running" },
      },
    });
    agent.notify("session/update", {
      sessionId: "child-live",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-live",
        senderSessionId: "child-live",
        recipientSessionId: sessionId,
        content: [{ type: "text", text: "Draft" }],
      },
    });
    agent.notify("session/update", {
      sessionId: "child-live",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-live",
        content: [{ type: "text", text: "Final" }],
      },
    });
    agent.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-live",
        state: { state: "idle", stopReason: "end_turn" },
      },
    });
    agent.respond(request, { stopReason: "end_turn" });
    return true;
  }
}
