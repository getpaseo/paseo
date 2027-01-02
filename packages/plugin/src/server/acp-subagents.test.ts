import { describe, expect, it, vi } from "vitest";
import {
  runAcpProvider,
  type AcpOptions,
  type AcpStream,
  type AcpStreamMessage,
  type AcpTransformer,
} from "./acp.js";
import type { ProviderEvent, ProviderInput } from "./provider.js";

const FULL_HOST_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "session.configure",
  "session.persistence",
  "session.list",
  "session.subsession",
  "session.subsession.lifecycle",
  "permission",
  "request.cancel",
] as const;

interface FakeAgentInstance {
  readonly index: number;
  readonly received: AcpStreamMessage[];
  send(message: AcpStreamMessage): void;
  close(): void;
}

interface FakeAgentHarness {
  readonly instances: FakeAgentInstance[];
  readonly initializeRequests: Array<{ index: number; params: Record<string, unknown> }>;
  connector(): AcpStream;
}

function createFakeAcpHarness(
  onMessage: (instance: FakeAgentInstance, message: AcpStreamMessage) => void,
): FakeAgentHarness {
  const instances: FakeAgentInstance[] = [];
  const initializeRequests: Array<{ index: number; params: Record<string, unknown> }> = [];

  return {
    instances,
    initializeRequests,
    connector(): AcpStream {
      const index = instances.length;
      const received: AcpStreamMessage[] = [];
      let readableController: ReadableStreamDefaultController<AcpStreamMessage> | null = null;
      let closed = false;

      const readable = new ReadableStream<AcpStreamMessage>({
        start(controller) {
          readableController = controller;
        },
        cancel() {
          closed = true;
        },
      });

      const instance: FakeAgentInstance = {
        index,
        received,
        send(message) {
          if (closed || !readableController) return;
          readableController.enqueue(message);
        },
        close() {
          if (closed) return;
          closed = true;
          try {
            readableController?.close();
          } catch {
            // Stream may already be closed.
          }
        },
      };
      instances.push(instance);

      const writable = new WritableStream<AcpStreamMessage>({
        write(message) {
          received.push(message);
          if ("method" in message && message.method === "initialize") {
            initializeRequests.push({
              index,
              params: (message.params ?? {}) as Record<string, unknown>,
            });
          }
          onMessage(instance, message);
        },
        close() {
          instance.close();
        },
        abort() {
          instance.close();
        },
      });

      return { readable, writable };
    },
  };
}

function openSessionInput(
  sessionId: string,
  options?: {
    requestId?: string;
    cwd?: string;
    persistence?: { version: number; data: { sessionId: string } };
    history?: "replay" | "skip";
  },
): Extract<ProviderInput, { type: "session.open" }> {
  return {
    type: "session.open",
    requestId: options?.requestId ?? `open-${sessionId}`,
    sessionId,
    config: {
      cwd: options?.cwd ?? "/repo",
      env: {},
      mcpServers: {},
      settings: {},
      persist: true,
    },
    ...(options?.persistence ? { persistence: options.persistence } : {}),
    history: options?.history ?? "skip",
  };
}

function promptInput(
  sessionId: string,
  text: string,
  clientMessageId = `msg-${sessionId}`,
): Extract<ProviderInput, { type: "session.prompt" }> {
  return {
    type: "session.prompt",
    sessionId,
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text }] },
    },
  };
}

function updateNotification(sessionId: string, update: Record<string, unknown>): AcpStreamMessage {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  };
}

async function waitForEvent(
  events: readonly ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
): Promise<void> {
  await expect.poll(() => events.some(predicate), { timeout: 10_000 }).toBe(true);
}

async function waitForEventCount(
  events: readonly ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  count: number,
): Promise<void> {
  await expect.poll(() => events.filter(predicate).length, { timeout: 10_000 }).toBe(count);
}

function sendLateReplayChunk(instance: FakeAgentInstance): void {
  queueMicrotask(() => {
    instance.send(
      updateNotification("replayed-child", {
        sessionUpdate: "session_message_chunk",
        messageId: "m-hist",
        content: { type: "text", text: "done" },
      }),
    );
    instance.send(
      updateNotification("replayed-child", {
        sessionUpdate: "session_message",
        messageId: "m-hist",
        senderSessionId: "persisted-root",
        recipientSessionId: "replayed-child",
      }),
    );
  });
}

describe("Plugin ACP v1 subagents", () => {
  it("advertises clientCapabilities.subagents only on live sessions with negotiated session.subsession.lifecycle and observer precedence", async () => {
    const runProbeAndOpen = async (input: {
      hostCapabilities: readonly string[];
      acpOptions?: AcpOptions;
      transformers?: readonly AcpTransformer[];
      runCatalogAndList?: boolean;
    }) => {
      const harness = createFakeAcpHarness((instance, message) => {
        if (!("id" in message) || !("method" in message)) return;
        if (message.method === "initialize") {
          instance.send({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
            },
          });
        } else if (message.method === "session/new") {
          instance.send({
            jsonrpc: "2.0",
            id: message.id,
            result: { sessionId: `native-${instance.index}` },
          });
        } else if (message.method === "session/list") {
          instance.send({ jsonrpc: "2.0", id: message.id, result: { sessions: [] } });
        } else if (message.method === "session/close") {
          instance.send({ jsonrpc: "2.0", id: message.id, result: {} });
        }
      });

      const provider = runAcpProvider({
        id: "acp-cap-test",
        label: "ACP Cap Test",
        connector: () => harness.connector(),
        acpOptions: input.acpOptions,
        transformers: input.transformers,
      });
      const connection = await provider.connect({
        versions: [1],
        capabilities: input.hostCapabilities,
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        if (input.runCatalogAndList) {
          await connection.send({ type: "catalog", requestId: "cat-1", cwd: "/repo" });
          await waitForEvent(events, (e) => e.type === "catalog");
          await connection.send({ type: "sessions", requestId: "list-1" });
          await waitForEvent(events, (e) => e.type === "sessions");
        }
        await connection.send(openSessionInput("root-1"));
        await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root-1");
        return {
          capabilities: connection.capabilities,
          inits: harness.initializeRequests.map((req) => req.params.clientCapabilities),
        };
      } finally {
        await connection.close();
      }
    };

    // 1. Default live session with full host capabilities: probes omit subagents, live session advertises {}.
    const standard = await runProbeAndOpen({
      hostCapabilities: FULL_HOST_CAPABILITIES,
      runCatalogAndList: true,
    });
    expect(standard.capabilities).toContain("session.subsession");
    expect(standard.capabilities).toContain("session.subsession.lifecycle");
    expect(standard.inits.length).toBeGreaterThanOrEqual(3);
    for (const probeCaps of standard.inits.slice(0, -1)) {
      expect(probeCaps).not.toHaveProperty("subagents");
    }
    expect(standard.inits.at(-1)).toMatchObject({ subagents: {} });

    // 2. Older daemon (host omits session.subsession.lifecycle): never advertises subagents.
    const olderDaemon = await runProbeAndOpen({
      hostCapabilities: ["prompt.message", "session.subsession", "session.persistence"],
    });
    expect(olderDaemon.capabilities).not.toContain("session.subsession.lifecycle");
    for (const caps of olderDaemon.inits) {
      expect(caps).not.toHaveProperty("subagents");
    }

    // 3. Plugin with createSessionObserver (Grok / Antigravity): observer owns subagents by default.
    const observerTransformer: AcpTransformer = { createSessionObserver: () => ({}) };
    const withObserver = await runProbeAndOpen({
      hostCapabilities: FULL_HOST_CAPABILITIES,
      transformers: [observerTransformer],
    });
    expect(withObserver.inits.at(-1)).not.toHaveProperty("subagents");

    // 4. Explicit opt-in alongside createSessionObserver.
    const optedInWithObserver = await runProbeAndOpen({
      hostCapabilities: FULL_HOST_CAPABILITIES,
      transformers: [observerTransformer],
      acpOptions: { clientCapabilities: { subagents: true } },
    });
    expect(optedInWithObserver.inits.at(-1)).toMatchObject({ subagents: {} });

    // 5. Explicit opt-out without observer.
    const optedOut = await runProbeAndOpen({
      hostCapabilities: FULL_HOST_CAPABILITIES,
      acpOptions: { clientCapabilities: { subagents: false } },
    });
    expect(optedOut.inits.at(-1)).not.toHaveProperty("subagents");
  });

  it("isolates concurrent roots spawning colliding native child IDs and handles nesting, cycles, per-session tools, and ignored child state updates", async () => {
    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const harness = createFakeAcpHarness((instance, message) => {
        if (!("id" in message) || !("method" in message)) return;
        if (message.method === "initialize") {
          instance.send({
            jsonrpc: "2.0",
            id: message.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          });
          return;
        }
        if (message.method === "session/new") {
          const nativeId = `native-root-${instance.index}`;
          instance.send({ jsonrpc: "2.0", id: message.id, result: { sessionId: nativeId } });
          return;
        }
        if (message.method === "session/prompt") {
          const params = message.params as { sessionId: string; prompt: Array<{ text?: string }> };
          const rootId = params.sessionId;
          const label = params.prompt[0]?.text ?? "root";

          // Both roots spawn the exact same native child ID "worker-1" + grandchild "deep-1".
          instance.send(
            updateNotification(rootId, {
              sessionUpdate: "subagent_update",
              sessionId: "worker-1",
              title: `${label} Worker`,
              description: "Explore",
              state: { state: "running" },
            }),
          );
          // Malformed cycle & reparent attempts must be rejected without failing the connection.
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "subagent_update",
              sessionId: rootId,
              title: "Cycle back to root",
            }),
          );
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "subagent_update",
              sessionId: "worker-1",
              title: "Self cycle",
            }),
          );
          // Valid nested grandchild inheriting cwd.
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "subagent_update",
              sessionId: "deep-1",
              title: `${label} Grandchild`,
              state: { state: "running" },
            }),
          );
          // Parent tool call with same toolCallId "shared-call" and { type: "session" } link.
          instance.send(
            updateNotification(rootId, {
              sessionUpdate: "tool_call",
              toolCallId: "shared-call",
              name: "launch_worker",
              title: `Spawn ${label}`,
              status: "completed",
              content: [{ type: "session", sessionId: "worker-1" }],
            }),
          );
          // Later wait call must NOT clobber worker-1's spawning toolCallId.
          instance.send(
            updateNotification(rootId, {
              sessionUpdate: "tool_call",
              toolCallId: "wait-call",
              name: "wait_worker",
              title: "Wait for worker",
              status: "completed",
              content: [
                { type: "session", sessionId: "worker-1" },
                { type: "content", content: { type: "text", text: "Wait completed with details" } },
              ],
            }),
          );
          // Child uses the exact same toolCallId "shared-call" and sends ignored parent-level updates.
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "tool_call",
              toolCallId: "shared-call",
              name: "custom_child_tool",
              title: "Child read",
              kind: "read",
              status: "completed",
              rawInput: { path: `/repo/${label}.ts` },
            }),
          );
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: `${label} thinking` },
            }),
          );
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `${label} result` },
            }),
          );
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "plan",
              entries: [{ content: `${label} step`, priority: "high", status: "completed" }],
            }),
          );
          // Child commands, config, and usage must NOT leak onto the parent session.
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "child-only", description: "Must be ignored" }],
            }),
          );
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "config_option_update",
              configOptions: [],
            }),
          );
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "usage_update",
              used: 999_999,
              size: 1_000_000,
              cost: { amount: 99, currency: "USD" },
            }),
          );
          instance.send(
            updateNotification("deep-1", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `${label} deep done` },
            }),
          );
          instance.send(
            updateNotification("worker-1", {
              sessionUpdate: "subagent_update",
              sessionId: "deep-1",
              state: { state: "idle", stopReason: "end_turn" },
            }),
          );
          instance.send(
            updateNotification(rootId, {
              sessionUpdate: "subagent_update",
              sessionId: "worker-1",
              state: { state: "idle", stopReason: "end_turn" },
            }),
          );
          instance.send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
          return;
        }
        if (message.method === "session/close") {
          instance.send({ jsonrpc: "2.0", id: message.id, result: {} });
        }
      });

      const transformer: AcpTransformer = {
        toolCall(snapshot) {
          if (snapshot.name !== "custom_child_tool") return snapshot;
          return { ...snapshot, title: `Transformed: ${snapshot.title}` };
        },
      };

      const provider = runAcpProvider({
        id: "acp-concurrent",
        label: "ACP Concurrent",
        connector: () => harness.connector(),
        transformers: [transformer],
      });
      const connection = await provider.connect({
        versions: [1],
        capabilities: FULL_HOST_CAPABILITIES,
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));

      try {
        await connection.send(openSessionInput("root-A", { cwd: "/repo-a" }));
        await connection.send(openSessionInput("root-B", { cwd: "/repo-b" }));
        await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root-A");
        await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root-B");

        await connection.send(promptInput("root-A", "Alpha", "m-a"));
        await connection.send(promptInput("root-B", "Beta", "m-b"));
        await waitForEventCount(
          events,
          (e) => e.type === "session.turn" && e.state === "completed",
          2,
        );

        const workerOpens = events.filter(
          (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
            e.type === "session.opened" && e.subagentId === "worker-1",
        );
        expect(workerOpens).toHaveLength(2);
        const workerA = workerOpens.find((e) => e.parentSessionId === "root-A")!;
        const workerB = workerOpens.find((e) => e.parentSessionId === "root-B")!;
        expect(workerA.sessionId).not.toBe(workerB.sessionId);
        expect(workerA.cwd).toBe("/repo-a");
        expect(workerB.cwd).toBe("/repo-b");
        expect(workerA.capabilities).toEqual(["session.subsession"]);

        // Grandchildren inherit their respective root's cwd and parent routing ID.
        const deepOpens = events.filter(
          (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
            e.type === "session.opened" && e.subagentId === "deep-1",
        );
        expect(deepOpens).toHaveLength(2);
        expect(deepOpens.find((e) => e.parentSessionId === workerA.sessionId)?.cwd).toBe("/repo-a");
        expect(deepOpens.find((e) => e.parentSessionId === workerB.sessionId)?.cwd).toBe("/repo-b");

        // toolCallId linked to "shared-call" and NOT clobbered by "wait-call".
        const workerAToolLinks = events.filter(
          (e): e is Extract<ProviderEvent, { type: "session.updated" }> =>
            e.type === "session.updated" &&
            e.sessionId === workerA.sessionId &&
            e.toolCallId !== undefined,
        );
        expect(workerAToolLinks).toEqual([
          expect.objectContaining({ sessionId: workerA.sessionId, toolCallId: "shared-call" }),
        ]);

        // Single-session launch tool collapses to sub_agent detail; rich wait tool stays non-sub_agent.
        const rootATools = events
          .filter(
            (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
              e.type === "timeline.item" && e.sessionId === "root-A" && e.item.type === "tool_call",
          )
          .map((e) => e.item as Extract<typeof e.item, { type: "tool_call" }>);
        expect(rootATools.find((t) => t.callId === "shared-call")?.detail).toMatchObject({
          type: "sub_agent",
          childSessionId: "worker-1",
          description: "Alpha Worker",
          subAgentType: "Explore",
        });
        expect(rootATools.find((t) => t.callId === "wait-call")?.detail.type).not.toBe("sub_agent");

        // Child tool call transformer applied and kept separate from parent's "shared-call".
        const workerATools = events
          .filter(
            (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
              e.type === "timeline.item" &&
              e.sessionId === workerA.sessionId &&
              e.item.type === "tool_call",
          )
          .map((e) => e.item as Extract<typeof e.item, { type: "tool_call" }>);
        expect(workerATools).toContainEqual(
          expect.objectContaining({
            callId: "shared-call",
            detail: expect.objectContaining({ type: "read", filePath: "/repo/Alpha.ts" }),
          }),
        );

        // Child commands & usage must NOT appear on parent.
        expect(events.some((e) => e.type === "session.commands")).toBe(false);
        expect(events.some((e) => e.type === "session.usage")).toBe(false);
      } finally {
        await connection.close();
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("handles child permissions, elicitations, idle+cancelled isolation, post-cancel tool updates, and session_message flows", async () => {
    let sessionInstance: FakeAgentInstance | null = null;
    const permissionReplies = new Map<string | number, unknown>();

    const harness = createFakeAcpHarness((instance, message) => {
      if ("id" in message && !("method" in message) && message.id !== null) {
        permissionReplies.set(message.id, "result" in message ? message.result : message.error);
        return;
      }
      if (!("id" in message) || !("method" in message)) return;
      if (message.method === "initialize") {
        instance.send({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
        return;
      }
      if (message.method === "session/new") {
        sessionInstance = instance;
        instance.send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-root" } });
        return;
      }
      if (message.method === "session/prompt") {
        // Spawn child-a and child-b (with grandchild gc-1 under child-a).
        instance.send(
          updateNotification("native-root", {
            sessionUpdate: "subagent_update",
            sessionId: "child-a",
            title: "Writer",
            description: "Edits files",
            state: { state: "running" },
          }),
        );
        instance.send(
          updateNotification("child-a", {
            sessionUpdate: "subagent_update",
            sessionId: "gc-1",
            title: "Grandchild",
            state: { state: "running" },
          }),
        );
        instance.send(
          updateNotification("native-root", {
            sessionUpdate: "subagent_update",
            sessionId: "child-b",
            title: "Reviewer",
            state: { state: "running" },
          }),
        );
        // Mirrored parent->child prompt message (parent outgoing suppressed, child incoming shown as user_message).
        instance.send(
          updateNotification("native-root", {
            sessionUpdate: "session_message",
            messageId: "m-prompt",
            senderSessionId: "native-root",
            recipientSessionId: "child-a",
            content: [{ type: "text", text: "Write the helper" }],
          }),
        );
        instance.send(
          updateNotification("child-a", {
            sessionUpdate: "session_message",
            messageId: "m-prompt",
            senderSessionId: "native-root",
            recipientSessionId: "child-a",
            content: [{ type: "text", text: "Write the helper" }],
          }),
        );
        // Child-a starts a Write tool and asks permission; gc-1 and child-b also ask permission/elicitation.
        instance.send(
          updateNotification("child-a", {
            sessionUpdate: "tool_call",
            toolCallId: "write-1",
            name: "Write",
            title: "Write helper.ts",
            kind: "edit",
            status: "in_progress",
            rawInput: { filePath: "/repo/helper.ts", newText: "export const x = 1;" },
          }),
        );
        instance.send({
          jsonrpc: "2.0",
          id: "perm-child-a",
          method: "session/request_permission",
          params: {
            sessionId: "child-a",
            toolCall: { toolCallId: "write-1", title: "Write helper.ts" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        instance.send({
          jsonrpc: "2.0",
          id: "perm-gc-1",
          method: "session/request_permission",
          params: {
            sessionId: "gc-1",
            toolCall: { toolCallId: "gc-call", title: "Run check" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
        instance.send({
          jsonrpc: "2.0",
          id: "elicit-child-b",
          method: "elicitation/create",
          params: {
            sessionId: "child-b",
            mode: "form",
            message: "Pick target branch",
            requestedSchema: {
              type: "object",
              properties: { branch: { type: "string", title: "Branch" } },
              required: ["branch"],
            },
          },
        });
        // Parent prompt returns immediately while background children keep running!
        instance.send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        return;
      }
      if (message.method === "session/close") {
        instance.send({ jsonrpc: "2.0", id: message.id, result: {} });
      }
    });

    const provider = runAcpProvider({
      id: "acp-perms",
      label: "ACP Perms",
      connector: () => harness.connector(),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: FULL_HOST_CAPABILITIES,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(openSessionInput("root-1"));
      await waitForEvent(events, (e) => e.type === "session.ready");

      await connection.send(promptInput("root-1", "Go"));
      await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "completed");

      // All 3 child permission/elicitation requests arrive on root with turnId: null and child labels,
      // and survive parent turn completion!
      await waitForEventCount(events, (e) => e.type === "session.permission", 3);

      const perms = events.filter(
        (e): e is Extract<ProviderEvent, { type: "session.permission" }> =>
          e.type === "session.permission",
      );
      const childAPerm = perms.find((p) => p.request.metadata?.childSessionId === "child-a")!;
      const gcPerm = perms.find((p) => p.request.metadata?.childSessionId === "gc-1")!;
      const childBElicit = perms.find((p) => p.request.metadata?.childSessionId === "child-b")!;

      expect(childAPerm.sessionId).toBe("root-1");
      expect(childAPerm.turnId).toBeNull();
      expect(childAPerm.request.title).toBe("Writer: Write helper.ts");
      expect(childAPerm.request.description).toBe("Writer (Edits files)");
      expect(childAPerm.request.detail).toMatchObject({
        type: "edit",
        filePath: "/repo/helper.ts",
      });

      expect(childBElicit.turnId).toBeNull();
      expect(childBElicit.request.kind).toBe("question");
      expect(childBElicit.request.title).toContain("Reviewer:");

      // Canceling child-a (idle + cancelled) cancels ONLY child-a's permission + open tool call,
      // leaving gc-1 and child-b pending!
      sessionInstance!.send(
        updateNotification("native-root", {
          sessionUpdate: "subagent_update",
          sessionId: "child-a",
          state: { state: "idle", stopReason: "cancelled" },
        }),
      );
      await expect.poll(() => permissionReplies.has("perm-child-a")).toBe(true);
      expect(permissionReplies.get("perm-child-a")).toEqual({
        outcome: { outcome: "cancelled" },
      });
      expect(permissionReplies.has("perm-gc-1")).toBe(false);
      expect(permissionReplies.has("elicit-child-b")).toBe(false);

      const childAOpen = events.find(
        (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
          e.type === "session.opened" && e.subagentId === "child-a",
      )!;
      // Open tool call marked canceled locally, then later tool_call_update after cancel is still accepted.
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: childAOpen.sessionId,
          item: expect.objectContaining({
            type: "tool_call",
            callId: "write-1",
            status: "canceled",
          }),
        }),
      );
      sessionInstance!.send(
        updateNotification("child-a", {
          sessionUpdate: "tool_call_update",
          toolCallId: "write-1",
          status: "completed",
          rawOutput: { ok: true },
        }),
      );
      await waitForEvent(
        events,
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === childAOpen.sessionId &&
          e.item.type === "tool_call" &&
          e.item.callId === "write-1" &&
          e.item.status === "completed",
      );

      // Answer child-b elicitation and gc-1 permission.
      await connection.send({
        type: "session.permission",
        sessionId: "root-1",
        permissionId: childBElicit.request.id,
        response: { behavior: "allow", updatedInput: { answers: { Question: "main" } } },
      });
      await connection.send({
        type: "session.permission",
        sessionId: "root-1",
        permissionId: gcPerm.request.id,
        response: { behavior: "allow", selectedActionId: "allow" },
      });
      await expect.poll(() => permissionReplies.has("elicit-child-b")).toBe(true);
      await expect.poll(() => permissionReplies.has("perm-gc-1")).toBe(true);
      expect(permissionReplies.get("elicit-child-b")).toEqual({
        action: "accept",
        content: { branch: "main" },
      });
      expect(permissionReplies.get("perm-gc-1")).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      });

      // Child-b finishes idle, then sends a post-idle parent-only session_message reply + unknown sender chunk.
      sessionInstance!.send(
        updateNotification("native-root", {
          sessionUpdate: "subagent_update",
          sessionId: "child-b",
          state: { state: "idle", stopReason: "end_turn" },
        }),
      );
      sessionInstance!.send(
        updateNotification("native-root", {
          sessionUpdate: "session_message",
          messageId: "reply-1",
          senderSessionId: "child-b",
          recipientSessionId: "native-root",
          content: [{ type: "text", text: "Review complete" }],
        }),
      );
      sessionInstance!.send(
        updateNotification("native-root", {
          sessionUpdate: "session_message",
          messageId: "unknown-1",
          senderSessionId: "external-worker",
          recipientSessionId: "native-root",
          content: [{ type: "text", text: "Heads up" }],
        }),
      );
      await waitForEvent(
        events,
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === "root-1" &&
          e.item.type === "notification" &&
          e.item.message === "From external-worker:\nHeads up",
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: "root-1",
          item: expect.objectContaining({
            type: "notification",
            level: "info",
            message: "From Reviewer:\nReview complete",
          }),
        }),
      );
      // Mirrored parent outgoing prompt was suppressed on root and shown as user_message on child-a.
      expect(
        events.some(
          (e) =>
            e.type === "timeline.item" &&
            e.sessionId === "root-1" &&
            e.item.type === "assistant_message" &&
            e.item.text.includes("Write the helper"),
        ),
      ).toBe(false);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: childAOpen.sessionId,
          item: expect.objectContaining({
            type: "user_message",
            text: "Write the helper",
          }),
        }),
      );
    } finally {
      await connection.close();
    }
  });

  it("handles session/load replay barrier (including loadReplayQuietPeriodMs), active-child unexpected exit, and close settlement", async () => {
    let liveInstance: FakeAgentInstance | null = null;
    const harness = createFakeAcpHarness((instance, message) => {
      if (!("id" in message) || !("method" in message)) return;
      if (message.method === "initialize") {
        instance.send({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
        return;
      }
      if (message.method === "session/load") {
        liveInstance = instance;
        // Replay a child BEFORE session/load returns, plus a late chunked replay after response (quiet period).
        instance.send(
          updateNotification("persisted-root", {
            sessionUpdate: "subagent_update",
            sessionId: "replayed-child",
            title: "Replayed Worker",
            state: { state: "running" },
          }),
        );
        instance.send(
          updateNotification("replayed-child", {
            sessionUpdate: "session_message_chunk",
            messageId: "m-hist",
            content: { type: "text", text: "Hist " },
          }),
        );
        instance.send({ jsonrpc: "2.0", id: message.id, result: {} });
        sendLateReplayChunk(instance);
        return;
      }
      if (message.method === "session/new") {
        liveInstance = instance;
        instance.send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "crash-root" } });
        return;
      }
      if (message.method === "session/prompt") {
        instance.send(
          updateNotification("crash-root", {
            sessionUpdate: "subagent_update",
            sessionId: "active-worker",
            title: "Active Worker",
            state: { state: "running" },
          }),
        );
        instance.send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        return;
      }
      if (message.method === "session/close") {
        instance.send({ jsonrpc: "2.0", id: message.id, result: {} });
      }
    });

    const provider = runAcpProvider({
      id: "acp-replay-and-exit",
      label: "ACP Replay",
      connector: () => harness.connector(),
      acpOptions: { loadReplayQuietPeriodMs: 25 },
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: FULL_HOST_CAPABILITIES,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send(
        openSessionInput("root-replay", {
          persistence: { version: 1, data: { sessionId: "persisted-root" } },
          history: "replay",
        }),
      );
      await waitForEvent(
        events,
        (e) => e.type === "session.ready" && e.sessionId === "root-replay",
      );

      const rootOpenIdx = events.findIndex(
        (e) => e.type === "session.opened" && e.sessionId === "root-replay",
      );
      const childOpenIdx = events.findIndex(
        (e) => e.type === "session.opened" && e.subagentId === "replayed-child",
      );
      const readyIdx = events.findIndex(
        (e) => e.type === "session.ready" && e.sessionId === "root-replay",
      );
      // Child session.opened MUST arrive strictly after root session.opened and before session.ready!
      expect(rootOpenIdx).toBeGreaterThanOrEqual(0);
      expect(childOpenIdx).toBeGreaterThan(rootOpenIdx);
      expect(childOpenIdx).toBeLessThan(readyIdx);

      const childOpen = events[childOpenIdx] as Extract<ProviderEvent, { type: "session.opened" }>;
      // Replayed state is history ("completed" / "State unknown"), never live "running"!
      expect(childOpen.status).toBe("completed");
      expect(childOpen.subtitle).toBe("State unknown");

      // Replayed chunked session_message flushed before session.ready.
      const msgIdx = events.findIndex(
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === childOpen.sessionId &&
          e.item.type === "user_message" &&
          e.item.text === "Hist done",
      );
      expect(msgIdx).toBeGreaterThan(childOpenIdx);
      expect(msgIdx).toBeLessThan(readyIdx);

      // Clean close emits child session.closed before root session.closed.
      await connection.send({
        type: "session.close",
        requestId: "close-replay",
        sessionId: "root-replay",
      });
      await waitForEvent(
        events,
        (e) => e.type === "request.completed" && e.requestId === "close-replay",
      );
      const childClosedIdx = events.findIndex(
        (e) => e.type === "session.closed" && e.sessionId === childOpen.sessionId,
      );
      const rootClosedIdx = events.findIndex(
        (e) => e.type === "session.closed" && e.sessionId === "root-replay",
      );
      expect(childClosedIdx).toBeGreaterThan(readyIdx);
      expect(childClosedIdx).toBeLessThan(rootClosedIdx);

      // Unexpected transport exit while a background subagent is active must settle child to
      // "completed" / "Disconnected" and emit session.runtime_failed (not silent idle retire).
      await connection.send(openSessionInput("root-crash"));
      await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "root-crash");
      await connection.send(promptInput("root-crash", "Start background worker"));
      await waitForEvent(
        events,
        (e) => e.type === "session.opened" && e.subagentId === "active-worker",
      );
      const activeOpen = events.find(
        (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
          e.type === "session.opened" && e.subagentId === "active-worker",
      )!;
      expect(activeOpen.status).toBe("running");

      liveInstance!.close();
      await waitForEvent(
        events,
        (e) => e.type === "session.runtime_failed" && e.sessionId === "root-crash",
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.updated",
          sessionId: activeOpen.sessionId,
          status: "completed",
          subtitle: "Disconnected",
        }),
      );
    } finally {
      await connection.close();
    }
  });
});
