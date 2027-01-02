import type { ChildProcess } from "node:child_process";
import diagnosticsChannel from "node:diagnostics_channel";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent as acpAgent,
  methods as acpMethods,
  PROTOCOL_VERSION,
  type SessionInfo,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import type {
  PluginAttachments,
  ProviderCapability,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderPermissionResponse,
  SavePluginImageInput,
} from "./provider.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { AgentTimelineItemPayloadSchema } from "@getpaseo/protocol/messages";
import {
  runAcpProvider,
  type AcpFormElicitationRequest,
  type AcpFormElicitationResult,
  type AcpOptions,
  type AcpRequestContext,
  type AcpSessionObserverContext,
  type AcpStreamMessage,
  type AcpTransformer,
  type AcpErrorContext,
  type AcpTurnEndContext,
} from "./acp.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) =>
        rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
      ),
  );
});

async function fakeAcp(source: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-acp-test-"));
  temporaryDirectories.push(directory);
  const executable = path.join(directory, "agent.cjs");
  await writeFile(executable, source, "utf8");
  return executable;
}

/** An ACP agent that only opens and closes sessions, for observer tests that never prompt. */
async function fakeObserverAcp(): Promise<string> {
  return fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-observer" } });
  } else if (message.method === "session/close") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`);
}

async function connect(
  executable: string,
  capabilities: string[],
  transformers?: Parameters<typeof runAcpProvider>[0]["transformers"],
): Promise<{ connection: ProviderConnection; events: ProviderEvent[] }> {
  const registration = runAcpProvider({
    id: "test-acp",
    label: "Test ACP",
    command: [process.execPath, executable],
    transformers,
  });
  const connection = await registration.connect({ versions: [1], capabilities });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return { connection, events };
}

function openInput(
  settings: Record<string, string> = {},
): Extract<ProviderInput, { type: "session.open" }> {
  return {
    type: "session.open",
    requestId: "open-1",
    sessionId: "session-1",
    config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings, persist: true },
    history: "skip",
  };
}

async function waitForEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
): Promise<ProviderEvent> {
  await expect.poll(() => events.find(predicate), { timeout: 3_000 }).toBeTruthy();
  return events.find(predicate)!;
}

interface ModelThinking {
  id: string;
  thinkingOptions?: readonly { id: string }[];
  defaultThinkingOptionId?: string;
}

function modelThinking(model: ModelThinking) {
  return {
    id: model.id,
    thinkingOptions: model.thinkingOptions?.map(optionId),
    defaultThinkingOptionId: model.defaultThinkingOptionId,
  };
}

function optionId(option: { id: string }): string {
  return option.id;
}

type AcpRequestMessage = Extract<AcpStreamMessage, { id: string | number | null; method: string }>;

interface ConnectorInstance {
  readonly requests: AcpRequestMessage[];
  readsCanceled: boolean;
  writesClosed: boolean;
  closeFromAgent(): void;
  request(method: string, params: unknown): Promise<unknown>;
  readonly lastRequestId: number | null;
  respond(request: AcpRequestMessage, result: unknown): void;
  reject(
    request: AcpRequestMessage,
    message: string,
    error?: { code?: number; data?: unknown },
  ): void;
  notify(method: string, params: unknown): void;
}

interface ConnectorResponse {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface ConnectorHarnessOptions {
  capabilities?: Record<string, unknown>;
  configOptions?: unknown[];
  /** Session updates the agent streams for a prompt (keyed by its text) before ending the turn. */
  promptUpdates?(promptText: string): unknown[];
  handleMessage?(instance: ConnectorInstance, message: AcpStreamMessage): boolean;
  handleRequest?(instance: ConnectorInstance, request: AcpRequestMessage): boolean;
}

function countRequests(instance: ConnectorInstance, method: string): number {
  return instance.requests.filter((request) => request.method === method).length;
}

function receiveConnectorMessage(
  instance: ConnectorInstance,
  message: AcpStreamMessage,
  options?: ConnectorHarnessOptions,
): void {
  if (!("method" in message)) return;
  if ("id" in message) instance.requests.push(message as AcpRequestMessage);
  if (options?.handleMessage?.(instance, message)) return;
  if (!("id" in message)) return;
  const request = message as AcpRequestMessage;
  if (options?.handleRequest?.(instance, request)) return;
  respondToConnectorRequest(instance, request, options);
}

function respondToConnectorRequest(
  instance: ConnectorInstance,
  request: AcpRequestMessage,
  options?: ConnectorHarnessOptions,
): void {
  if (request.method === "initialize") {
    instance.respond(request, {
      protocolVersion: request.params
        ? (request.params as { protocolVersion: number }).protocolVersion
        : PROTOCOL_VERSION,
      agentCapabilities: options?.capabilities ?? {},
    });
  } else if (request.method === "session/new" || request.method === "session/load") {
    instance.respond(request, {
      sessionId: "connector-session",
      modes: null,
      configOptions: options?.configOptions ?? [],
    });
  } else if (request.method === "session/prompt") {
    const { prompt } = request.params as { prompt: Array<{ type: string; text?: string }> };
    const promptText = prompt.find((part) => part.type === "text")?.text ?? "";
    for (const update of options?.promptUpdates?.(promptText) ?? []) {
      instance.notify("session/update", { sessionId: "connector-session", update });
    }
    instance.respond(request, { stopReason: "end_turn" });
  } else if (request.method === "session/close") {
    instance.respond(request, {});
  } else if (request.method === "session/set_config_option") {
    const params = request.params as { configId: string; value: string | boolean };
    instance.respond(request, {
      configOptions: (options?.configOptions ?? []).map((option) =>
        (option as { id?: string }).id === params.configId
          ? Object.assign({}, option, { currentValue: params.value })
          : option,
      ),
    });
  }
}

function connectorHarness(options?: ConnectorHarnessOptions) {
  const instances: ConnectorInstance[] = [];
  const connector = () => {
    let controller!: ReadableStreamDefaultController<AcpStreamMessage>;
    let requestSequence = 0;
    const responses = new Map<number, ConnectorResponse>();
    const instance: ConnectorInstance = {
      requests: [],
      readsCanceled: false,
      writesClosed: false,
      closeFromAgent: () => controller.close(),
      request: (method, params) => {
        const response = new Promise<unknown>((resolve, reject) => {
          requestSequence += 1;
          responses.set(requestSequence, { resolve, reject });
          controller.enqueue({ jsonrpc: "2.0", id: requestSequence, method, params });
        });
        void response.catch(() => undefined);
        return response;
      },
      get lastRequestId() {
        return requestSequence > 0 ? requestSequence : null;
      },
      respond: (request, result) => controller.enqueue({ jsonrpc: "2.0", id: request.id, result }),
      reject: (request, message, { code = -32603, data } = {}) =>
        controller.enqueue({
          jsonrpc: "2.0",
          id: request.id,
          error: { code, message, ...(data === undefined ? {} : { data }) },
        }),
      notify: (method, params) => controller.enqueue({ jsonrpc: "2.0", method, params }),
    };
    instances.push(instance);
    const readable = new ReadableStream<AcpStreamMessage>({
      start(value) {
        controller = value;
      },
      cancel() {
        instance.readsCanceled = true;
      },
    });
    const writable = new WritableStream<AcpStreamMessage>({
      write(message) {
        if (!("method" in message)) {
          if (typeof message.id !== "number") return;
          const response = responses.get(message.id);
          if (!response) return;
          responses.delete(message.id);
          if ("error" in message) {
            response.reject(
              new Error(
                message.error.data === undefined
                  ? message.error.message
                  : `${message.error.message}: ${JSON.stringify(message.error.data)}`,
              ),
            );
          } else response.resolve(message.result);
          return;
        }
        receiveConnectorMessage(instance, message, options);
      },
      close() {
        instance.writesClosed = true;
      },
      abort() {
        instance.writesClosed = true;
      },
    });
    return { readable, writable };
  };
  return { connector, instances };
}

const basicAgent = `const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") setTimeout(() => send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: [] } }), 150);
  else if (message.method === "session/prompt") send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
});`;

describe("runAcpProvider", () => {
  it.each(["replay", "skip"] as const)(
    "handles trailing load updates with %s history",
    async (history) => {
      const sessionId = "connector-session";
      const notifyUpdate = (runtime: ConnectorInstance, update: unknown) =>
        runtime.notify("session/update", { sessionId, update });
      const { connector, instances } = connectorHarness({
        capabilities: { loadSession: true },
        handleRequest(runtime, request) {
          if (request.method !== "session/load") return false;
          notifyUpdate(runtime, {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "help", description: "Help" }],
          });
          runtime.respond(request, { configOptions: [] });
          setTimeout(() => {
            notifyUpdate(runtime, {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "previous question" },
            });
            notifyUpdate(runtime, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "previous answer" },
            });
          }, 100);
          return true;
        },
      });
      const connection = await runAcpProvider({
        id: "load",
        label: "Load",
        connector,
        acpOptions: {
          waitForInitialCommands: true,
          initialCommandsTimeoutMs: 10_000,
          loadReplayQuietPeriodMs: 200,
        },
      }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send({
          ...openInput(),
          history,
          persistence: { version: 1, data: { sessionId } },
        });
        await waitForEvent(events, (event) => event.type === "session.ready");
        notifyUpdate(instances[1], {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "stale history outside the replay window" },
        });
        notifyUpdate(instances[1], {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "different", description: "Different" }],
        });
        await waitForEvent(
          events,
          (event) => event.type === "session.commands" && event.commands[0]?.name === "different",
        );
        const items = events
          .filter((event) => event.type === "timeline.item")
          .map((event) => event.item);
        expect(items).toEqual(
          history === "skip"
            ? []
            : [
                expect.objectContaining({ type: "user_message", text: "previous question" }),
                expect.objectContaining({ type: "assistant_message", text: "previous answer" }),
              ],
        );
        expect(events.some((event) => event.type === "session.turn")).toBe(false);
      } finally {
        await connection.close();
      }
    },
  );

  it.each(["replay", "skip"] as const)(
    "keeps same-batch live updates separate from %s history at the load response",
    async (history) => {
      const sessionId = "connector-session";
      const { connector } = connectorHarness({
        handleRequest(runtime, request) {
          if (request.method === "initialize") {
            runtime.respond(request, {
              protocolVersion: PROTOCOL_VERSION,
              agentInfo: { name: "Test ACP", version: "2.0.0" },
              agentCapabilities: { loadSession: true },
            });
            return true;
          }
          if (request.method !== "session/load") return false;
          // Malformed child frame before the load response must not desync live parent sequencing.
          runtime.notify("session/update", {
            sessionId: "child-session",
            update: { sessionUpdate: "agent_message_chunk" },
          });
          runtime.notify("session/update", { sessionId, update: textChunk("Historical") });
          runtime.respond(request, { configOptions: [] });
          runtime.notify("session/update", { sessionId, update: textChunk("Live ") });
          runtime.notify("session/update", { sessionId, update: textChunk("reply") });
          runtime.notify("session/update", {
            sessionId,
            update: textChunk("Explicit", "agent_message_chunk", "live-id"),
          });
          return true;
        },
      });
      const connection = await runAcpProvider({
        id: "ordered-load",
        label: "Ordered Load",
        connector,
        acpOptions: {
          loadReplayQuietPeriodMs: 100,
          loadReplayEndsAtResponse: (agentInfo) => agentInfo?.version === "2.0.0",
        },
      }).connect({ versions: [1], capabilities: ["session.persistence"] });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send({
          ...openInput(),
          history,
          persistence: { version: 1, data: { sessionId } },
        });
        await waitForEvent(events, (event) => event.type === "session.ready");
        await waitForEvent(
          events,
          (event) =>
            event.type === "timeline.item" && event.item.id === '["agent_message_chunk","live-id"]',
        );
        const opened = events.findIndex((event) => event.type === "session.opened");
        expect(timelineProjection(events.slice(0, opened))).toEqual(
          history === "skip"
            ? []
            : [{ type: "assistant_message", id: "agent_message_chunk:1", text: "Historical" }],
        );
        const liveId = history === "skip" ? "agent_message_chunk:1" : "agent_message_chunk:2";
        expect(timelineProjection(events.slice(opened))).toEqual([
          { type: "assistant_message", id: liveId, text: "Live " },
          { type: "assistant_message", id: liveId, text: "Live reply" },
          { type: "assistant_message", id: '["agent_message_chunk","live-id"]', text: "Explicit" },
        ]);
      } finally {
        await connection.close();
      }
    },
  );

  it("keeps history that streams after session/load for longer than five quiet periods", async () => {
    const sessionId = "connector-session";
    const historyLength = 40;
    let stream: ReturnType<typeof setInterval> | undefined;
    const { connector } = connectorHarness({
      capabilities: { loadSession: true },
      handleRequest(runtime, request) {
        if (request.method !== "session/load") return false;
        runtime.respond(request, { configOptions: [] });
        let sent = 0;
        stream = setInterval(() => {
          runtime.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: `answer-${sent}`,
              content: { type: "text", text: `previous answer ${sent}` },
            },
          });
          sent += 1;
          if (sent === historyLength) clearInterval(stream);
        }, 20);
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "load",
      label: "Load",
      connector,
      acpOptions: { loadReplayQuietPeriodMs: 100 },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        ...openInput(),
        history: "replay",
        persistence: { version: 1, data: { sessionId } },
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      expect(events.filter((event) => event.type === "timeline.item")).toHaveLength(historyLength);
    } finally {
      clearInterval(stream);
      await connection.close();
    }
  });

  it("closes without waiting for history that is still streaming after session/load", async () => {
    const sessionId = "connector-session";
    let stream: ReturnType<typeof setInterval> | undefined;
    const { connector } = connectorHarness({
      capabilities: { loadSession: true },
      handleRequest(runtime, request) {
        if (request.method !== "session/load") return false;
        runtime.respond(request, { configOptions: [] });
        stream = setInterval(() => {
          if (runtime.readsCanceled) return;
          runtime.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "previous answer" },
            },
          });
        }, 20);
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "load",
      label: "Load",
      connector,
      acpOptions: { loadReplayQuietPeriodMs: 100 },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        ...openInput(),
        history: "replay",
        persistence: { version: 1, data: { sessionId } },
      });
      await waitForEvent(events, (event) => event.type === "timeline.item");
      const outcome = await Promise.race([
        connection.close().then(() => "closed"),
        new Promise((resolve) => setTimeout(() => resolve("still replaying"), 1_000)),
      ]);
      expect(outcome).toBe("closed");
    } finally {
      clearInterval(stream);
    }
  });

  it("keeps history left unread while the event loop stalled past the quiet period", async () => {
    const sessionId = "connector-session";
    const notifyAnswer = (runtime: ConnectorInstance, text: string) =>
      runtime.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: text,
          content: { type: "text", text },
        },
      });
    const { connector } = connectorHarness({
      capabilities: { loadSession: true },
      handleRequest(runtime, request) {
        if (request.method !== "session/load") return false;
        runtime.respond(request, { configOptions: [] });
        notifyAnswer(runtime, "read before the stall");
        // Stall after the timers phase, so the overdue quiet timer runs before the next I/O poll.
        const stall = () => {
          // Like bytes waiting in the agent's pipe: readable only once the loop polls I/O again.
          setImmediate(() => notifyAnswer(runtime, "unread during the stall"));
          const stalledUntil = performance.now() + 250;
          while (performance.now() < stalledUntil);
        };
        setTimeout(() => setImmediate(stall), 30);
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "load",
      label: "Load",
      connector,
      acpOptions: { loadReplayQuietPeriodMs: 100 },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        ...openInput(),
        history: "replay",
        persistence: { version: 1, data: { sessionId } },
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      expect(
        events.filter((event) => event.type === "timeline.item").map((event) => event.item),
      ).toEqual([
        expect.objectContaining({ text: "read before the stall" }),
        expect.objectContaining({ text: "unread during the stall" }),
      ]);
    } finally {
      await connection.close();
    }
  });

  it("does not extend the load replay wait for session_info_update notifications", async () => {
    const sessionId = "connector-session";
    let stream: ReturnType<typeof setInterval> | undefined;
    const { connector } = connectorHarness({
      capabilities: { loadSession: true },
      handleRequest(runtime, request) {
        if (request.method !== "session/load") return false;
        runtime.respond(request, { configOptions: [] });
        runtime.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "answer-1",
            content: { type: "text", text: "previous answer" },
          },
        });
        stream = setInterval(() => {
          if (runtime.readsCanceled) return;
          runtime.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "session_info_update",
              title: "Updated title",
            },
          });
        }, 20);
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "load",
      label: "Load",
      connector,
      acpOptions: { loadReplayQuietPeriodMs: 100 },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        ...openInput(),
        history: "replay",
        persistence: { version: 1, data: { sessionId } },
      });
      const outcome = await Promise.race([
        waitForEvent(events, (event) => event.type === "session.ready").then(() => "ready"),
        new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_000)),
      ]);
      expect(outcome).toBe("ready");
      expect(events.filter((event) => event.type === "timeline.item")).toHaveLength(1);
    } finally {
      clearInterval(stream);
      await connection.close();
    }
  });

  it("fails session open without emitting session.ready or leaking the session when the ACP process crashes mid-replay", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-crash-replay-"));
    const script = path.join(dir, "crash-replay-agent.mjs");
    await writeFile(
      script,
      `
      import { createInterface } from "node:readline";
      const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === "session/load") {
          const sid = msg.params.sessionId;
          send({ id: msg.id, result: { configOptions: [] } });
          send({
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m-1",
                content: { type: "text", text: "partial history" },
              },
            },
          });
          if (sid === "crash-session") {
            setTimeout(() => process.exit(1), 20);
          }
        } else if (msg.method === "session/close") {
          send({ id: msg.id, result: {} });
        }
      });
      `,
    );
    const connection = await runAcpProvider({
      id: "crash-replay",
      label: "Crash Replay",
      command: [process.execPath, script],
      // The exit has to be reported before the quiet period ends the replay, or the open
      // succeeds. A Windows process exit can take longer than 100 ms.
      acpOptions: { loadReplayQuietPeriodMs: 1_000 },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        ...openInput(),
        requestId: "req-crash",
        sessionId: "session-1",
        history: "replay",
        persistence: { version: 1, data: { sessionId: "crash-session" } },
      });
      await waitForEvent(
        events,
        (event) => event.type === "request.failed" && event.requestId === "req-crash",
      );
      expect(events.some((event) => event.type === "session.ready")).toBe(false);

      // The failed open must not leave a dead session registered under "session-1".
      await connection.send({
        ...openInput(),
        requestId: "req-retry",
        sessionId: "session-1",
        history: "replay",
        persistence: { version: 1, data: { sessionId: "healthy-session" } },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.ready" && event.requestId === "req-retry",
      );
    } finally {
      await connection.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a multi-read tool result started during an event-loop stall past the quiet period", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-large-stall-replay-"));
    const script = path.join(dir, "large-stall-agent.mjs");
    const outputBytes = 256 * 1024;
    await writeFile(
      script,
      `
      import { createInterface } from "node:readline";
      const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === "session/load") {
          const sid = msg.params.sessionId;
          send({
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m-before",
                content: { type: "text", text: "before the stall" },
              },
            },
          });
          send({ id: msg.id, result: { configOptions: [] } });
          setTimeout(() => {
            send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "shell-large",
                  name: "run_command",
                  title: "Large output",
                  kind: "execute",
                  status: "completed",
                  rawInput: { CommandLine: "cat large.log" },
                  rawOutput: { output: "x".repeat(${outputBytes}), exit_code: 0 },
                },
              },
            });
          }, 50);
        } else if (msg.method === "session/close") {
          send({ id: msg.id, result: {} });
        }
      });
      `,
    );
    const connection = await runAcpProvider({
      id: "large-stall",
      label: "Large Stall",
      command: [process.execPath, script],
      acpOptions: { loadReplayQuietPeriodMs: 200 },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    const events: ProviderEvent[] = [];
    let stalled = false;
    const stallEventLoop = () => {
      const until = performance.now() + 350;
      while (performance.now() < until);
    };
    const scheduleStall = () => setImmediate(stallEventLoop);
    connection.onEvent((event) => {
      events.push(event);
      if (!stalled && event.type === "session.config") {
        stalled = true;
        // Stall after the timers phase so the overdue quiet timer runs before the next I/O poll;
        // the 256 KiB tool result fills the pipe during the stall and spans multiple stdout reads.
        setTimeout(scheduleStall, 20);
      }
    });
    try {
      await connection.send({
        ...openInput(),
        history: "replay",
        persistence: { version: 1, data: { sessionId: "large-session" } },
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      const items = events
        .filter((event) => event.type === "timeline.item")
        .map((event) => event.item);
      expect(items).toEqual([
        expect.objectContaining({ type: "assistant_message", text: "before the stall" }),
        expect.objectContaining({ type: "tool_call", callId: "shell-large", status: "completed" }),
      ]);
    } finally {
      await connection.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto-accepts ordinary permissions only in the unattended mode and refuses to switch while busy", async () => {
    const modeConfig = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
      ],
    };
    const approval = {
      sessionId: "connector-session",
      toolCall: { toolCallId: "tool", title: "Write a file", rawInput: {} },
      options: [
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    };
    let finishPrompt: (() => void) | undefined;
    let stopping = false;
    const outcomes: unknown[] = [];
    const { connector } = connectorHarness({
      configOptions: [modeConfig],
      handleMessage(_runtime, message) {
        if (!("method" in message) || message.method !== "session/cancel") return false;
        stopping = true;
        return true;
      },
      handleRequest(runtime, request) {
        if (request.method !== "session/prompt") return false;
        void runtime.request("session/request_permission", approval).then((outcome) => {
          outcomes.push(outcome);
          if (stopping) {
            stopping = false;
            runtime.respond(request, { stopReason: "cancelled" });
          } else {
            finishPrompt = () => runtime.respond(request, { stopReason: "end_turn" });
          }
          return undefined;
        });
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "unattended",
      label: "Unattended",
      connector,
      acpOptions: {
        autoAcceptMode: {
          mode: { id: "full-access", label: "Full access" },
          nativeMode: "default",
          default: true,
        },
      },
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const configure = async (requestId: string, mode: string) => {
      await connection.send({
        type: "session.configure",
        requestId,
        sessionId: "session-1",
        changes: { mode },
      });
      return waitForEvent(events, (event) => "requestId" in event && event.requestId === requestId);
    };
    const prompt = (id: string) =>
      connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: id,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: id }] },
        },
      });
    try {
      await connection.send({ type: "catalog", requestId: "catalog" });
      expect(await waitForEvent(events, (event) => event.type === "catalog")).toMatchObject({
        catalog: {
          defaultMode: "full-access",
          modes: expect.arrayContaining([
            { id: "full-access", label: "Full access", isUnattended: true },
          ]),
        },
      });
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await prompt("unattended");
      await expect
        .poll(() => outcomes[0])
        .toEqual({ outcome: { outcome: "selected", optionId: "once" } });
      expect(events.some((event) => event.type === "session.permission")).toBe(false);
      expect(await configure("busy", "plan")).toMatchObject({ type: "request.failed" });
      finishPrompt!();
      await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(await configure("leave", "default")).toMatchObject({ type: "request.completed" });

      await prompt("interactive");
      const interactivePermission = await waitForEvent(
        events,
        (event) => event.type === "session.permission",
      );
      expect(await configure("pending", "full-access")).toMatchObject({ type: "request.failed" });
      expect(outcomes).toHaveLength(1);
      await connection.send({
        type: "session.interrupt",
        requestId: "stop",
        sessionId: "session-1",
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:interactive" &&
          event.state === "canceled",
      );
      await expect.poll(() => outcomes[1]).toEqual({ outcome: { outcome: "cancelled" } });
      await connection.send({
        type: "session.permission",
        sessionId: "session-1",
        permissionId: interactivePermission.request.id,
        response: { behavior: "allow" },
      });
      expect(await configure("enter", "full-access")).toMatchObject({ type: "request.completed" });
      expect(events.some((event) => event.type === "session.runtime_failed")).toBe(false);
      expect(
        events.filter((event) => event.type === "session.config").map((event) => event.config.mode),
      ).toEqual(["full-access", "default", "full-access"]);
    } finally {
      await connection.close();
    }
  });

  it("accepts a prompt as soon as the session reports ready", async () => {
    const { connector } = connectorHarness();
    const connection = await runAcpProvider({
      id: "ready-acp",
      label: "Ready ACP",
      connector,
    }).connect({ versions: [1], capabilities: ["prompt.message"] });
    try {
      const prompted = Promise.withResolvers<void>();
      connection.onEvent((event) => {
        if (event.type !== "session.ready") return;
        void connection
          .send({
            type: "session.prompt",
            sessionId: event.sessionId!,
            prompt: {
              clientMessageId: "first",
              delivery: "auto",
              input: { type: "message", content: [{ type: "text", text: "Hi" }] },
            },
          })
          .then(prompted.resolve, prompted.reject);
      });
      await connection.send(openInput());
      await prompted.promise;
    } finally {
      await connection.close();
    }
  });

  it("uses config options for mode selection when the agent exposes no legacy modes", async () => {
    const { connector } = connectorHarness({
      configOptions: [
        {
          id: "permissions",
          category: "mode",
          name: "Permissions",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default" },
            { value: "edit", name: "Accept edits" },
          ],
        },
      ],
    });
    const connection = await runAcpProvider({ id: "modes", label: "Modes", connector }).connect({
      versions: [1],
      capabilities: ["session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      const input = openInput();
      input.config.mode = "edit";
      await connection.send(input);
      expect(
        await waitForEvent(
          events,
          (event) => event.type === "session.config" || event.type === "request.failed",
        ),
      ).toMatchObject({
        type: "session.config",
        config: { mode: "edit", modes: [{ id: "default" }, { id: "edit" }], settings: [] },
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.configure",
        requestId: "default",
        sessionId: input.sessionId,
        changes: { mode: "default" },
      });
      expect(
        await waitForEvent(
          events,
          (event) => event.type === "session.config" && event.config.mode === "default",
        ),
      ).toBeDefined();
    } finally {
      await connection.close();
    }
  });

  it("spawns the daemon-resolved launch for probes, catalogues, listing, and sessions", async () => {
    const executable = await fakeAcp(`
if (process.env.LAUNCH_TOKEN !== "resolved" || process.env.CLAUDECODE || process.env.PASEO_NODE_ENV) process.exit(1);
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  let result;
  if (message.method === "initialize") result = { protocolVersion: message.params.protocolVersion, agentCapabilities: { sessionCapabilities: { list: {} } } };
  else if (message.method === "session/new") result = { sessionId: "native", configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "resolved", options: [{ value: "resolved", name: require("node:fs").realpathSync(message.params.cwd) === process.cwd() ? (process.env.SESSION_TOKEN || "probe") : "wrong cwd" }] }] };
  else if (message.method === "session/list") result = { sessions: [] };
  else return;
  send({ jsonrpc: "2.0", id: message.id, result });
});`);
    const registration = runAcpProvider({
      id: "launch-acp",
      label: "Launch ACP",
      command: ["missing-default-command"],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.list"],
      launch: { command: process.execPath, args: [executable], env: { LAUNCH_TOKEN: "resolved" } },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "catalog",
        requestId: "catalog",
        cwd: path.dirname(executable),
      });
      expect(await waitForEvent(events, (event) => event.type === "catalog")).toMatchObject({
        catalog: { models: [{ id: "resolved", label: "probe" }] },
      });
      await connection.send({ type: "sessions", requestId: "list" });
      expect(await waitForEvent(events, (event) => event.type === "sessions")).toMatchObject({
        sessions: [],
      });
      const input = openInput();
      input.config.env = { SESSION_TOKEN: "session" };
      input.config.cwd = path.dirname(executable);
      await connection.send(input);
      expect(await waitForEvent(events, (event) => event.type === "session.config")).toMatchObject({
        config: { models: [{ id: "resolved", label: "session" }] },
      });
    } finally {
      await connection.close();
    }
  });

  it("short-circuits workspace-only global discovery with zero spawns", async () => {
    let unavailable = false;
    const harness = connectorHarness({
      handleRequest(instance, request) {
        if (unavailable && request.method === "initialize") {
          instance.reject(request, "Bridge unavailable");
          return true;
        }
        return false;
      },
    });
    const registration = runAcpProvider({
      id: "workspace-acp",
      label: "Workspace ACP",
      connector: harness.connector,
      acpOptions: { workspaceOnlyCatalog: true },
    });
    expect(registration.getCatalogCacheKey).toBeUndefined();
    const connection = await registration.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      unavailable = true;
      const spawnsBefore = harness.instances.length;
      await connection.send({ type: "catalog", requestId: "global" });
      expect(await waitForEvent(events, (event) => event.type === "catalog")).toEqual({
        type: "catalog",
        requestId: "global",
        catalog: { models: [], modes: [] },
      });
      expect(harness.instances.length).toBe(spawnsBefore);
    } finally {
      await connection.close();
    }
  });

  it("rejects connection cleanly when the ACP executable does not exist", async () => {
    const registration = runAcpProvider({
      id: "missing-acp",
      label: "Missing ACP",
      command: [path.join(tmpdir(), `missing-acp-${process.pid}`)],
      acpOptions: { startupTimeoutMs: 250 },
    });

    await expect(
      registration.connect({ versions: [1], capabilities: ["prompt.message"] }),
    ).rejects.toThrow(/ENOENT|spawn/u);
  });

  it("accepts an official ACP SDK stream connector instead of a command", async () => {
    const connector = () => {
      const clientToAgent = new TransformStream();
      const agentToClient = new TransformStream();
      const agentConnection = acpAgent()
        .onRequest(acpMethods.agent.initialize, async () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {},
        }))
        .onRequest(acpMethods.agent.session.new, async () => ({
          sessionId: "sdk-session",
          modes: null,
          configOptions: [],
        }))
        .onRequest(acpMethods.agent.session.prompt, async () => ({ stopReason: "end_turn" }))
        .onNotification(acpMethods.agent.session.cancel, async () => undefined)
        .connect({
          writable: agentToClient.writable,
          readable: clientToAgent.readable,
        });
      void agentConnection;
      return {
        writable: clientToAgent.writable,
        readable: agentToClient.readable,
      };
    };
    const registration = runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector,
    });

    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());

    await waitForEvent(events, (event) => event.type === "session.ready");
    expect(connection.capabilities).toEqual(["prompt.message"]);
    await connection.close();
  });

  it("maps permission behavior to the first matching ACP option", async () => {
    const harness = connectorHarness();
    const registration = runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "permission"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    const allow = harness.instances[1]!.request("session/request_permission", {
      sessionId: "connector-session",
      toolCall: {
        toolCallId: "tool-allow",
        title: "Allow tool",
        kind: "execute",
        status: "pending",
        content: [],
        rawInput: {},
      },
      options: [
        { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    const allowEvent = await waitForEvent(
      events,
      (event) => event.type === "session.permission" && event.request.title === "Allow tool",
    );
    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: allowEvent.request.id,
      response: { behavior: "allow" },
    });
    await expect(allow).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-always" },
    });

    const deny = harness.instances[1]!.request("session/request_permission", {
      sessionId: "connector-session",
      toolCall: {
        toolCallId: "tool-deny",
        title: "Deny tool",
        kind: "execute",
        status: "pending",
        content: [],
        rawInput: {},
      },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-always", name: "Always reject", kind: "reject_always" },
        { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
      ],
    });
    const denyEvent = await waitForEvent(
      events,
      (event) => event.type === "session.permission" && event.request.title === "Deny tool",
    );
    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: denyEvent.request.id,
      response: { behavior: "deny" },
    });
    await expect(deny).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "reject-always" },
    });
    await connection.close();
  });

  it.each(["completed", "failed"] as const)(
    "drops a pending permission once the agent marks its tool call %s",
    async (status) => {
      const harness = connectorHarness();
      const connection = await runAcpProvider({
        id: "sdk-acp",
        label: "SDK ACP",
        connector: harness.connector,
      }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      const agent = harness.instances[1]!;
      const toolCall = {
        toolCallId: "tool-withdrawn",
        title: "Reach example.org",
        kind: "other" as const,
        status: "pending" as const,
      };
      agent.notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call", ...toolCall },
      });
      const outcome = agent.request("session/request_permission", {
        sessionId: "connector-session",
        toolCall,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      const withdrawnEvent = await waitForEvent(
        events,
        (event) =>
          event.type === "session.permission" && event.request.title === "Reach example.org",
      );

      // The agent withdraws the request: its tool call ends without an answer.
      agent.notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tool-withdrawn", status },
      });

      await expect(outcome).resolves.toEqual({ outcome: { outcome: "cancelled" } });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === withdrawnEvent.request.id,
      );
      await connection.close();
    },
  );

  it("rejects an explicit ACP permission option with the wrong behavior", async () => {
    const harness = connectorHarness();
    const registration = runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "permission"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    const permission = harness.instances[1]!.request("session/request_permission", {
      sessionId: "connector-session",
      toolCall: {
        toolCallId: "tool-explicit",
        title: "Explicit tool",
        kind: "execute",
        status: "pending",
        content: [],
        rawInput: {},
      },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    const explicitEvent = await waitForEvent(
      events,
      (event) => event.type === "session.permission" && event.request.title === "Explicit tool",
    );
    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: explicitEvent.request.id,
      response: { behavior: "allow", selectedActionId: "missing" },
    });
    await expect(
      waitForEvent(
        events,
        (event) =>
          event.type === "session.runtime_failed" && event.error.message.includes("'missing'"),
      ),
    ).resolves.toBeDefined();

    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: explicitEvent.request.id,
      response: { behavior: "allow", selectedActionId: "reject-once" },
    });
    await expect(
      waitForEvent(
        events,
        (event) =>
          event.type === "session.runtime_failed" &&
          event.error.message.includes("'reject-once'") &&
          event.error.message.includes("does not match 'allow' behavior"),
      ),
    ).resolves.toBeDefined();

    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: explicitEvent.request.id,
      response: { behavior: "allow", selectedActionId: "allow-once" },
    });
    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    await connection.close();
  });

  it("closes both connector directions for the probe and live session", async () => {
    const harness = connectorHarness();
    const registration = runAcpProvider({
      id: "owned-acp",
      label: "Owned ACP",
      connector: harness.connector,
    });

    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    expect(harness.instances).toHaveLength(1);

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    await connection.close();

    expect(harness.instances).toHaveLength(2);
    expect(harness.instances[0]).toMatchObject({ readsCanceled: true, writesClosed: true });
    expect(harness.instances[1]).toMatchObject({ readsCanceled: true, writesClosed: true });
  });

  it.each([
    { loadSession: false, offersPersistence: true, persist: true },
    { loadSession: true, offersPersistence: false, persist: true },
    { loadSession: true, offersPersistence: true, persist: false },
  ])(
    "reports connector EOF with loadSession=$loadSession, offered persistence=$offersPersistence, persist=$persist",
    async ({ loadSession, offersPersistence, persist }) => {
      const probe = connectorHarness({ capabilities: { loadSession: true } });
      const { connector, instances } = connectorHarness({ capabilities: { loadSession } });
      const registration = runAcpProvider({
        id: "eof-acp",
        label: "EOF ACP",
        connector: () => (probe.instances.length === 0 ? probe.connector() : connector()),
      });
      const connection = await registration.connect({
        versions: [1],
        capabilities: offersPersistence
          ? ["prompt.message", "session.persistence"]
          : ["prompt.message"],
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        const input = openInput();
        await connection.send({ ...input, config: { ...input.config, persist } });
        await waitForEvent(events, (event) => event.type === "session.ready");
        instances[0]!.closeFromAgent();
        await expect(
          waitForEvent(
            events,
            (event) => event.type === "session.closed" || event.type === "session.runtime_failed",
          ),
        ).resolves.toMatchObject({
          type: "session.runtime_failed",
          sessionId: "session-1",
          error: { message: "ACP transport closed unexpectedly" },
        });
      } finally {
        await connection.close();
      }
    },
  );

  it("retires an idle resumable session on unexpected connector EOF", async () => {
    const { connector, instances } = connectorHarness({
      capabilities: { loadSession: true },
    });
    const registration = runAcpProvider({ id: "eof-acp", label: "EOF ACP", connector });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      instances[1]!.closeFromAgent();
      await expect(
        waitForEvent(
          events,
          (event) => event.type === "session.closed" || event.type === "session.runtime_failed",
        ),
      ).resolves.toEqual({ type: "session.closed", sessionId: "session-1" });
      expect(events.some((event) => event.type === "session.runtime_failed")).toBe(false);
    } finally {
      await connection.close();
    }
    expect(instances[1]!.writesClosed).toBe(true);
  });

  it.each(["configuration", "permission"] as const)(
    "reports connector EOF while a resumable session is waiting for %s",
    async (work) => {
      const { connector, instances } = connectorHarness({
        capabilities: { loadSession: true },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "a",
            options: [
              { name: "A", value: "a" },
              { name: "B", value: "b" },
            ],
          },
        ],
        handleRequest: (_instance, request) => request.method === "session/set_config_option",
      });
      const registration = runAcpProvider({ id: "eof-acp", label: "EOF ACP", connector });
      const connection = await registration.connect({
        versions: [1],
        capabilities: ["prompt.message", "session.persistence", "session.configure", "permission"],
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send(openInput());
        await waitForEvent(events, (event) => event.type === "session.ready");
        const agent = instances[1]!;
        if (work === "configuration") {
          await connection.send({
            type: "session.configure",
            requestId: "configure-1",
            sessionId: "session-1",
            changes: { model: "b" },
          });
          await expect.poll(() => countRequests(agent, "session/set_config_option")).toBe(1);
        } else {
          void agent.request("session/request_permission", {
            sessionId: "connector-session",
            toolCall: { toolCallId: "tool-1", title: "Run tool", status: "pending" },
            options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
          });
          await waitForEvent(events, (event) => event.type === "session.permission");
        }
        agent.closeFromAgent();
        await expect(
          waitForEvent(
            events,
            (event) => event.type === "session.closed" || event.type === "session.runtime_failed",
          ),
        ).resolves.toMatchObject({ type: "session.runtime_failed", sessionId: "session-1" });
      } finally {
        await connection.close();
      }
    },
  );

  it("reports a resumable ACP subprocess exit during a prompt", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "session/prompt") process.exit(2);
  if (id === undefined) return;
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true } }
    : { sessionId: "native-1" };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});`);
    const { connection, events } = await connect(executable, [
      "prompt.message",
      "session.persistence",
    ]);
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "prompt-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "exit" }] },
        },
      });
      await expect(
        waitForEvent(
          events,
          (event) => event.type === "session.closed" || event.type === "session.runtime_failed",
        ),
      ).resolves.toMatchObject({
        type: "session.runtime_failed",
        error: { message: "ACP process exited (2)" },
      });
    } finally {
      await connection.close();
    }
  });

  it("settles an active auto prompt before admitting its auto replacement", async () => {
    const order: string[] = [];
    let firstPrompt: AcpRequestMessage | null = null;
    let activePrompts = 0;
    let maximumActivePrompts = 0;
    const harness = connectorHarness({
      handleMessage(instance, message) {
        if (!("method" in message)) return false;
        const request = "id" in message ? (message as AcpRequestMessage) : null;
        if (message.method === "session/prompt" && request) {
          const promptNumber = firstPrompt ? "second" : "first";
          order.push(`prompt:${promptNumber}`);
          activePrompts += 1;
          maximumActivePrompts = Math.max(maximumActivePrompts, activePrompts);
          if (!firstPrompt) {
            firstPrompt = request;
          } else {
            activePrompts -= 1;
            instance.respond(request, { stopReason: "end_turn" });
          }
          return true;
        }
        if (message.method === "session/cancel") {
          order.push("cancel");
          activePrompts -= 1;
          instance.respond(firstPrompt!, { stopReason: "cancelled" });
          return true;
        }
        return false;
      },
    });
    const registration = runAcpProvider({
      id: "overlap-acp",
      label: "Overlap ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "first",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "first" }] },
      },
    });
    await expect.poll(() => countRequests(harness.instances[1]!, "session/prompt")).toBe(1);
    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "second",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "second" }] },
      },
    });

    await waitForEvent(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.turnId === "acp:second" &&
        event.state === "completed",
    );
    expect(order).toEqual(["prompt:first", "cancel", "prompt:second"]);
    expect(maximumActivePrompts).toBe(1);
    const firstTerminal = events.findIndex(
      (event) =>
        event.type === "session.turn" && event.turnId === "acp:first" && event.state === "canceled",
    );
    const secondAdmission = events.findIndex(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === "second",
    );
    expect(firstTerminal).toBeGreaterThan(-1);
    expect(firstTerminal).toBeLessThan(secondAdmission);
    await connection.close();
  });

  it.each([
    ["end_turn", "completed", "completed"],
    ["cancelled", "canceled", "canceled"],
  ] as const)(
    "closes a transformer's running tool row when the turn ends with %s",
    async (stopReason, turnState, rowStatus) => {
      const harness = connectorHarness({
        handleMessage(instance, message) {
          if (!("method" in message) || !("id" in message)) return false;
          if (message.method !== "session/prompt") return false;
          instance.notify("vendor/phase", { id: "phase-1", label: "Preparing" });
          instance.respond(message as AcpRequestMessage, { stopReason });
          return true;
        },
      });
      const registration = runAcpProvider({
        id: "vendor-row-acp",
        label: "Vendor row ACP",
        connector: harness.connector,
        transformers: [
          {
            notification(notification) {
              if (notification.method !== "vendor/phase") return null;
              return {
                type: "timeline",
                item: {
                  type: "tool_call",
                  id: "phase-1",
                  callId: "phase-1",
                  name: "Vendor phase",
                  detail: { type: "plain_text", label: "Preparing" },
                  status: "running",
                  error: null,
                },
              };
            },
          },
        ],
      });
      const connection = await registration.connect({
        versions: [1],
        capabilities: ["prompt.message"],
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "first",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "first" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === turnState,
      );

      const rows = events.flatMap((event) =>
        event.type === "timeline.item" && event.item.id === "phase-1" ? [event.item] : [],
      );
      expect(rows.map((row) => row.type === "tool_call" && row.status)).toEqual([
        "running",
        rowStatus,
      ]);
      const closed = events.findIndex(
        (event) =>
          event.type === "timeline.item" &&
          event.item.id === "phase-1" &&
          event.item.type === "tool_call" &&
          event.item.status === rowStatus,
      );
      const terminal = events.findIndex(
        (event) => event.type === "session.turn" && event.state === turnState,
      );
      expect(closed).toBeLessThan(terminal);
      // The wire contract only accepts a failed tool call with a non-null error.
      expect(rows.at(-1)).toMatchObject({ error: null });
      await connection.close();
    },
  );

  it("cancels an in-progress ACP tool call with the canceled turn instead of failing it without an error", async () => {
    const harness = connectorHarness({
      handleMessage(instance, message) {
        if (!("method" in message) || !("id" in message)) return false;
        if (message.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Run tests",
            kind: "execute",
            status: "in_progress",
          },
        });
        instance.respond(message as AcpRequestMessage, { stopReason: "cancelled" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "cancel-tool-acp",
      label: "Cancel tool ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "first",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "first" }] },
      },
    });
    await waitForEvent(
      events,
      (event) => event.type === "session.turn" && event.state === "canceled",
    );

    const rows = events.flatMap((event) =>
      event.type === "timeline.item" && event.item.id === "tool-1" ? [event.item] : [],
    );
    expect(rows.at(-1)).toMatchObject({ type: "tool_call", status: "canceled", error: null });
    await connection.close();
  });

  it.each([
    { counts: null, context: false, expected: [] },
    {
      counts: { totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      context: false,
      expected: [
        {
          turnId: "acp:first",
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined },
        },
      ],
    },
    {
      counts: { totalTokens: 18971, inputTokens: 12152, outputTokens: 78, cachedReadTokens: 6741 },
      context: true,
      expected: [
        {
          turnId: undefined,
          usage: { contextWindowUsedTokens: 42, contextWindowMaxTokens: 100, totalCostUsd: 0.25 },
        },
        {
          turnId: "acp:first",
          usage: {
            inputTokens: 12152,
            outputTokens: 78,
            cachedInputTokens: 6741,
            contextWindowUsedTokens: 42,
            contextWindowMaxTokens: 100,
            totalCostUsd: 0.25,
          },
        },
      ],
    },
  ])(
    "forwards prompt-result usage $counts while preserving context updates: $context",
    async ({ counts, context, expected }) => {
      const harness = connectorHarness({
        handleRequest(instance, message) {
          if (message.method !== "session/prompt") return false;
          if (context)
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: {
                sessionUpdate: "usage_update",
                used: 42,
                size: 100,
                cost: { amount: 0.25, currency: "USD" },
              },
            });
          instance.respond(message, {
            stopReason: "end_turn",
            ...(counts ? { usage: counts } : {}),
          });
          return true;
        },
      });
      const registration = runAcpProvider({
        id: "usage-acp",
        label: "Usage ACP",
        connector: harness.connector,
      });
      const connection = await registration.connect({
        versions: [1],
        capabilities: ["prompt.message"],
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send(openInput());
        await waitForEvent(events, (event) => event.type === "session.ready");
        await connection.send({
          type: "session.prompt",
          sessionId: "session-1",
          prompt: {
            clientMessageId: "first",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "hello" }] },
          },
        });
        await waitForEvent(
          events,
          (event) => event.type === "session.turn" && event.state === "completed",
        );
        const usage = events.flatMap((event) =>
          event.type === "session.usage" ? [{ turnId: event.turnId, usage: event.usage }] : [],
        );
        expect(usage).toEqual(expected);
        const lastUsage = events.findLastIndex((event) => event.type === "session.usage");
        const completed = events.findIndex(
          (event) => event.type === "session.turn" && event.state === "completed",
        );
        expect(lastUsage).toBeLessThan(completed);
      } finally {
        await connection.close();
      }
    },
  );

  it("sends attachments to the agent as readable text, not JSON", async () => {
    const prompts: unknown[] = [];
    const harness = connectorHarness({
      handleRequest(instance, message) {
        if (message.method !== "session/prompt") return false;
        prompts.push((message.params as { prompt: unknown }).prompt);
        instance.respond(message, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "attachment-acp",
      label: "Attachment ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "first",
          delivery: "auto",
          input: {
            type: "message",
            content: [
              { type: "text", text: "Read these" },
              {
                type: "uploaded_file",
                id: "upload-1",
                fileName: "notes.txt",
                mimeType: "text/plain",
                size: 14,
                path: "/tmp/uploads/upload-1/notes.txt",
              },
              {
                type: "forge_issue",
                mimeType: "application/paseo-forge-issue",
                number: 7,
                title: "Broken thing",
                url: "https://github.com/acme/app/issues/7",
              },
              { type: "text", mimeType: "text/plain", title: "Pasted", text: "pasted body" },
            ],
          },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(prompts).toEqual([
        [
          { type: "text", text: "Read these" },
          {
            type: "text",
            text: "Uploaded file: notes.txt\nPath: /tmp/uploads/upload-1/notes.txt\nMIME: text/plain\nSize: 14 bytes",
          },
          {
            type: "text",
            text: "GitHub Issue #7: Broken thing\nhttps://github.com/acme/app/issues/7",
          },
          { type: "text", text: "pasted body" },
        ],
      ]);
    } finally {
      await connection.close();
    }
  });

  it.each([
    { status: "failed", output: undefined, error: { message: "Tool failed" } },
    { status: "failed", output: null, error: { message: "Tool failed" } },
    {
      status: "failed",
      output: { message: "File not found" },
      error: { message: "File not found" },
    },
    { status: "failed", output: "Permission denied", error: "Permission denied" },
    { status: "completed", output: null, error: null },
  ] as const)(
    "keeps a $status ACP tool with output $output valid on the history wire",
    async ({ status, output, error }) => {
      const harness = connectorHarness({
        promptUpdates: () => [
          {
            sessionUpdate: "tool_call",
            toolCallId: "read-1",
            title: "Read file",
            kind: "read",
            status: "in_progress",
          },
          { sessionUpdate: "tool_call_update", toolCallId: "read-1", status, rawOutput: output },
        ],
      });
      const registration = runAcpProvider({
        id: "tool-history-acp",
        label: "Tool history ACP",
        connector: harness.connector,
      });
      const connection = await registration.connect({
        versions: [1],
        capabilities: ["prompt.message"],
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send(openInput());
        await waitForEvent(events, (event) => event.type === "session.ready");
        await connection.send({
          type: "session.prompt",
          sessionId: "session-1",
          prompt: {
            clientMessageId: "first",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Read a file" }] },
          },
        });
        await waitForEvent(
          events,
          (event) => event.type === "session.turn" && event.state === "completed",
        );
        const rows = events.flatMap((event) =>
          event.type === "timeline.item" && event.item.id === "read-1" ? [event.item] : [],
        );
        expect(rows).toHaveLength(2);
        for (const row of rows) {
          expect(AgentTimelineItemPayloadSchema.safeParse(row).success).toBe(true);
        }
        expect(rows.at(-1)).toMatchObject({ type: "tool_call", status, error });
      } finally {
        await connection.close();
      }
    },
  );

  it("serializes configuration mutations", async () => {
    let releaseMutation: (() => void) | null = null;
    const configOptions = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "a",
        options: [
          { name: "A", value: "a" },
          { name: "B", value: "b" },
        ],
      },
    ];
    const harness = connectorHarness({
      capabilities: { loadSession: true },
      configOptions,
      handleRequest(instance, request) {
        if (request.method !== "session/set_config_option") return false;
        const value = (request.params as { value: string }).value;
        if (value !== "first") return false;
        releaseMutation = () =>
          instance.respond(request, {
            configOptions: configOptions.map((option) =>
              Object.assign({}, option, { currentValue: value }),
            ),
          });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "lane-acp",
      label: "Lane ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    await connection.send({
      type: "session.configure",
      requestId: "configure-first",
      sessionId: "session-1",
      changes: { model: "first" },
    });
    await connection.send({
      type: "session.configure",
      requestId: "configure-second",
      sessionId: "session-1",
      changes: { model: "second" },
    });
    await expect
      .poll(() => countRequests(harness.instances[1]!, "session/set_config_option"))
      .toBe(1);
    releaseMutation!();
    await waitForEvent(
      events,
      (event) => event.type === "request.completed" && event.requestId === "configure-second",
    );
    expect(
      events
        .filter(
          (event) => event.type === "request.completed" && event.requestId.startsWith("configure-"),
        )
        .map((event) => (event as Extract<ProviderEvent, { type: "request.completed" }>).requestId),
    ).toEqual(["configure-first", "configure-second"]);

    await connection.close();
  });

  it("does not claim exact permission policy, listing, image, or configuration support", async () => {
    const executable = await fakeAcp(basicAgent);
    const { connection, events } = await connect(executable, [
      "prompt.message",
      "prompt.image",
      "session.configure",
      "session.list",
      "permission.tool_policy",
    ]);

    expect(connection.capabilities).toEqual(["prompt.message", "session.configure"]);
    await connection.send(openInput());
    const opened = await waitForEvent(events, (event) => event.type === "session.opened");
    expect(opened).toMatchObject({ capabilities: ["prompt.message"] });
    await waitForEvent(events, (event) => event.type === "session.ready");
    await expect(
      connection.send({
        type: "session.configure",
        requestId: "configure-unsupported",
        sessionId: "session-1",
        changes: { model: "not-advertised" },
      }),
    ).rejects.toThrow("session.configure");
    await connection.close();
  });

  it("derives optional connection capabilities from ACP initialization", async () => {
    const executable = await fakeAcp(`const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: {
    protocolVersion: message.params.protocolVersion,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true },
      sessionCapabilities: { list: {} },
    },
  } });
});`);
    const { connection } = await connect(executable, [
      "prompt.message",
      "prompt.image",
      "session.list",
      "session.persistence",
    ]);

    expect(connection.capabilities).toEqual([
      "prompt.message",
      "prompt.image",
      "session.list",
      "session.persistence",
    ]);
    await connection.close();
  });

  it("acknowledges admission before session creation completes", async () => {
    const executable = await fakeAcp(basicAgent);
    const { connection, events } = await connect(executable, ["prompt.message"]);
    let ready = false;
    const admission = connection.send(openInput()).then(() => {
      ready = true;
      return undefined;
    });

    await admission;
    expect(ready).toBe(true);
    expect(events).toEqual([]);
    await waitForEvent(events, (event) => event.type === "session.ready");
    await connection.close();
  });

  it("rejects provider inputs after the ACP connection closes", async () => {
    const harness = connectorHarness();
    const registration = runAcpProvider({
      id: "closed-acp",
      label: "Closed ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({ versions: [1], capabilities: [] });

    await connection.close();
    await expect(connection.send({ type: "catalog", requestId: "too-late" })).rejects.toThrow(
      "ACP provider connection is closed",
    );
    expect(harness.instances).toHaveLength(1);
  });

  it("cancels delayed session creation and closes its connector on connection close", async () => {
    let delayedNew: AcpRequestMessage | null = null;
    const harness = connectorHarness({
      handleRequest(_instance, request) {
        if (request.method !== "session/new") return false;
        delayedNew = request;
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "delayed-open-acp",
      label: "Delayed open ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await expect.poll(() => delayedNew).not.toBeNull();

    await connection.close();

    expect(harness.instances[1]).toMatchObject({ readsCanceled: true, writesClosed: true });
    expect(events).toEqual([]);
  });

  it("refuses unsupported steering before sending an ACP prompt", async () => {
    const executable = await fakeAcp(basicAgent);
    const { connection, events } = await connect(executable, ["prompt.message"]);
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    await expect(
      connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-1",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "change course" }] },
        },
      }),
    ).rejects.toThrow("prompt.steer");
    expect(events.some((event) => event.type === "session.prompt_result")).toBe(false);
    await connection.close();
  });

  it("keeps configuration observable state atomic when a later field fails", async () => {
    const executable = await fakeAcp(`const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let model = "a";
const options = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ name: "A", value: "a" }, { name: "B", value: "b" }] },
  { id: "verbosity", name: "Verbosity", type: "select", currentValue: "quiet", options: [{ name: "Quiet", value: "quiet" }, { name: "Loud", value: "loud" }] },
];
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: options() } });
  else if (message.method === "session/set_config_option" && message.params.configId === "verbosity") send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "verbosity rejected" } });
  else if (message.method === "session/set_config_option") { model = message.params.value; send({ jsonrpc: "2.0", id: message.id, result: { configOptions: options() } }); }
});`);
    const { connection, events } = await connect(executable, [
      "prompt.message",
      "session.configure",
    ]);
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "session-1",
      changes: { model: "b", settings: { verbosity: "loud" } },
    });
    await waitForEvent(
      events,
      (event) => event.type === "request.failed" && event.requestId === "configure-1",
    );
    const configs = events.filter((event) => event.type === "session.config");
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({ config: { model: "a" } });
    await connection.close();
  });

  it.each([1, 64])(
    "commits transformer config notifications once and discards them on rollback (%i per response)",
    async (notificationCount) => {
      const executable = await fakeAcp(`const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (...messages) => process.stdout.write(messages.map((message) => JSON.stringify(message) + "\\n").join(""));
let model = "a";
const options = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ name: "A", value: "a" }, { name: "B", value: "b" }] },
  { id: "late", name: "Late", type: "select", currentValue: "ok", options: [{ name: "Ok", value: "ok" }, { name: "Fail", value: "fail" }] },
];
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: options() } });
  else if (message.method === "session/set_config_option" && message.params.configId === "late") send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "late rejected" } });
  else if (message.method === "session/set_config_option") {
    model = message.params.value;
    send(
      ...Array.from({ length: ${notificationCount} }, () => ({ jsonrpc: "2.0", method: "vendor/config", params: { model } })),
      { jsonrpc: "2.0", id: message.id, result: { configOptions: options() } },
    );
  }
});`);
      const transformer = {
        notification(notification: { method: string; params: unknown }) {
          if (notification.method !== "vendor/config") return null;
          const params = notification.params as { model: string };
          return {
            type: "config" as const,
            config: {
              model: params.model,
              models: [{ id: params.model, label: `Transformer ${params.model}` }],
              modes: [],
              thinkingOptions: [],
              settings: [],
            },
          };
        },
      };
      const { connection, events } = await connect(
        executable,
        ["prompt.message", "session.configure"],
        [transformer],
      );
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      const initialConfigCount = events.filter((event) => event.type === "session.config").length;

      await connection.send({
        type: "session.configure",
        requestId: "transformer-initial-failure",
        sessionId: "session-1",
        changes: { model: "b", settings: { late: "fail" } },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "request.failed" && event.requestId === "transformer-initial-failure",
      );
      expect(events.filter((event) => event.type === "session.config")).toHaveLength(
        initialConfigCount,
      );

      await connection.send({
        type: "session.configure",
        requestId: "transformer-success",
        sessionId: "session-1",
        changes: { model: "b" },
      });
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "transformer-success",
      );
      let configs = events.filter((event) => event.type === "session.config");
      expect(configs).toHaveLength(initialConfigCount + 1);
      expect(configs.at(-1)).toMatchObject({
        config: { model: "b", models: [{ label: "Transformer b" }] },
      });

      await connection.send({
        type: "session.configure",
        requestId: "transformer-failure",
        sessionId: "session-1",
        changes: { model: "a", settings: { late: "fail" } },
      });
      await waitForEvent(
        events,
        (event) => event.type === "request.failed" && event.requestId === "transformer-failure",
      );
      configs = events.filter((event) => event.type === "session.config");
      expect(configs).toHaveLength(initialConfigCount + 1);
      expect(configs.at(-1)).toMatchObject({ config: { model: "b" } });
      await connection.close();
    },
  );

  it("discovers each model's own thinking options when the agent describes only the selected model", async () => {
    const executable = await fakeAcp(`const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const levels = (values) => values.map((value) => ({ name: value[0].toUpperCase() + value.slice(1), value }));
const thinking = {
  neon: { currentValue: "high", options: levels(["low", "high", "xhigh"]) },
  carbon: { currentValue: "medium", options: levels(["low", "medium", "high"]) },
};
let model = "neon";
const options = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ name: "Neon", value: "neon" }, { name: "Carbon", value: "carbon" }, { name: "Orchestrator", value: "orchestrator" }] },
  ...(thinking[model] ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", ...thinking[model] }] : []),
];
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: options() } });
  else if (message.method === "session/set_config_option") {
    if (message.params.configId === "model") model = message.params.value;
    send({ jsonrpc: "2.0", id: message.id, result: { configOptions: options() } });
  }
});`);
    let modelSeenByTransformer: unknown;
    const registration = runAcpProvider({
      id: "test-acp",
      label: "Test ACP",
      command: [process.execPath, executable],
      acpOptions: { perModelThinkingOptions: true },
      transformers: [
        {
          async discover(catalog, { config }) {
            modelSeenByTransformer = (await config.read()).model;
            return catalog;
          },
        },
      ],
    });
    const connection = await registration.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "catalog", requestId: "catalog-1", cwd: process.cwd() });
      const event = await waitForEvent(
        events,
        (candidate) => candidate.type === "catalog" || candidate.type === "request.failed",
      );
      if (event.type !== "catalog") throw new Error(`Expected catalog, got ${event.type}`);
      expect(event.catalog.defaultModel).toBe("neon");
      expect(event.catalog.models.map(modelThinking)).toEqual([
        { id: "neon", thinkingOptions: ["low", "high", "xhigh"], defaultThinkingOptionId: "high" },
        {
          id: "carbon",
          thinkingOptions: ["low", "medium", "high"],
          defaultThinkingOptionId: "medium",
        },
        { id: "orchestrator", thinkingOptions: [], defaultThinkingOptionId: undefined },
      ]);
      expect(modelSeenByTransformer).toBe("neon");
    } finally {
      await connection.close();
    }
  });

  it("preserves model descriptions and _meta on discovered models for transformers", async () => {
    const harness = connectorHarness({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "devstral-2",
          options: [
            {
              value: "devstral-2",
              name: "Devstral 2",
              description: "mistral/devstral-2",
              _meta: { thinking_levels: ["low", "high"] },
            },
            {
              group: "Small",
              options: [
                {
                  value: "devstral-small",
                  name: "Devstral Small",
                  _meta: { thinking_levels: ["off", "high"] },
                },
              ],
            },
          ],
        },
      ],
    });
    const registration = runAcpProvider({
      id: "meta-models",
      label: "Meta Models",
      connector: harness.connector,
    });
    const connection = await registration.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "catalog", requestId: "catalog-1" });
      const event = await waitForEvent(
        events,
        (candidate) => candidate.type === "catalog" || candidate.type === "request.failed",
      );
      if (event.type !== "catalog") throw new Error(`Expected catalog, got ${event.type}`);
      expect(event.catalog.models).toEqual([
        {
          id: "devstral-2",
          label: "Devstral 2",
          description: "mistral/devstral-2",
          metadata: { thinking_levels: ["low", "high"] },
        },
        {
          id: "devstral-small",
          label: "Devstral Small",
          metadata: { thinking_levels: ["off", "high"] },
        },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("selects the model control when an agent files several controls under the model category", async () => {
    const executable = await fakeAcp(`const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let model = "small";
const modes = { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }, { id: "ask", name: "Ask" }] };
const options = () => [
  { id: "provider", name: "Provider", category: "model", type: "select", currentValue: "gateway", options: [{ name: "Gateway", value: "gateway" }, { name: "Local", value: "local" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ name: "Small", value: "small" }, { name: "Large", value: "large" }] },
  { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "auto", options: [{ name: "Auto", value: "auto" }, { name: "Ask", value: "ask" }] },
  { id: "fast", name: "Fast Mode", category: "model", type: "select", currentValue: "false", options: [{ name: "Off", value: "false" }, { name: "On", value: "true" }] },
];
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes, configOptions: options() } });
  else if (message.method === "session/set_config_option") {
    if (message.params.configId === "model") model = message.params.value;
    send({ jsonrpc: "2.0", id: message.id, result: { configOptions: options() } });
  }
});`);
    const { connection, events } = await connect(executable, [
      "prompt.message",
      "session.configure",
    ]);
    await connection.send({ type: "catalog", requestId: "catalog-1" });
    await waitForEvent(events, (event) => event.type === "catalog");
    expect(events.find((event) => event.type === "catalog")).toMatchObject({
      catalog: {
        defaultModel: "small",
        models: [
          { id: "small", label: "Small" },
          { id: "large", label: "Large" },
        ],
      },
    });

    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "session-1",
      changes: { model: "large" },
    });
    await waitForEvent(
      events,
      (event) => event.type === "request.completed" && event.requestId === "configure-1",
    );
    const config = events.findLast((event) => event.type === "session.config");
    expect(config).toMatchObject({ config: { model: "large" } });
    if (config?.type !== "session.config") throw new Error("Expected session.config");
    expect(config.config.settings?.map((setting) => setting.id)).toEqual(["provider", "fast"]);
    await connection.close();
  });

  it("applies opening configuration in the order the agent lists its options", async () => {
    const executable = await fakeAcp(`const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let provider = "first";
let model = "first-saved";
const saved = { first: "first-saved", second: "second-saved" };
const select = (id, currentValue, values) => ({ id, name: id, category: "model", type: "select", currentValue, options: values.map((value) => ({ name: value, value })) });
const options = () => [
  select("provider", provider, ["first", "second"]),
  select("model", model, ["first-saved", "second-saved", "second-chosen"]),
];
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", configOptions: options() } });
  else if (message.method === "session/set_config_option") {
    if (message.params.configId === "provider") { provider = message.params.value; model = saved[provider]; }
    if (message.params.configId === "model") model = message.params.value;
    send({ jsonrpc: "2.0", id: message.id, result: { configOptions: options() } });
  }
});`);
    const { connection, events } = await connect(executable, [
      "prompt.message",
      "session.configure",
    ]);
    const input = openInput({ provider: "second" });

    await connection.send({ ...input, config: { ...input.config, model: "second-chosen" } });

    await waitForEvent(events, (event) => event.type === "session.ready");
    expect(events.findLast((event) => event.type === "session.config")).toMatchObject({
      config: { model: "second-chosen" },
    });
    await connection.close();
  });

  it("gives discovery transformers the discovered session configuration facade", async () => {
    const executable = await fakeAcp(`const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "catalog-native", modes: null, configOptions: [{ id: "flavor", name: "Flavor", type: "select", currentValue: "mint", options: [{ name: "Mint", value: "mint" }] }] } });
});`);
    let discovered: Readonly<Record<string, unknown>> | null = null;
    const { connection, events } = await connect(
      executable,
      [],
      [
        {
          async discover(catalog, context) {
            discovered = await context.config.read();
            return catalog;
          },
        },
      ],
    );

    await connection.send({ type: "catalog", requestId: "catalog-1" });
    await waitForEvent(events, (event) => event.type === "catalog");
    expect(discovered).toEqual({ flavor: "mint" });
    await connection.close();
  });

  it("drains heavy ACP stderr while initializing", async () => {
    const executable = await fakeAcp(
      `process.stderr.write("x".repeat(2 * 1024 * 1024));\n${basicAgent}`,
    );
    const { connection, events } = await connect(executable, ["prompt.message"]);
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    await connection.close();
  });

  it("publishes runtime failure when the ACP process dies", async () => {
    const executable = await fakeAcp(`const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: [] } });
    setTimeout(() => process.exit(17), 20);
  }
});`);
    const { connection, events } = await connect(executable, ["prompt.message"]);
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    const failure = await waitForEvent(events, (event) => event.type === "session.runtime_failed");
    expect(failure).toMatchObject({
      sessionId: "session-1",
      error: { message: expect.stringContaining("17") },
    });
    await connection.close();
  });

  it("escalates shutdown when an ACP process ignores SIGTERM", async () => {
    const executable = await fakeAcp(`const readline = require("node:readline");
process.on("SIGTERM", () => {});
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: [] } });
});`);
    const { connection, events } = await connect(executable, ["prompt.message"]);
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    const startedAt = Date.now();
    await connection.close();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(Date.now() - startedAt).toBeLessThan(2_500);
  });
});

async function hangingCatalogAgent(): Promise<{ executable: string; catalogCwd: string }> {
  const catalogCwd = await mkdtemp(path.join(tmpdir(), "paseo-acp-hanging-catalog-"));
  temporaryDirectories.push(catalogCwd);
  // The catalogue probe records its PID and stays resident like an agent that ignores EOF.
  const executable = await fakeAcp(`const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const catalogCwd = ${JSON.stringify(catalogCwd)};
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new" && message.params.cwd === catalogCwd) {
    setInterval(() => undefined, 1_000);
    fs.writeFileSync(path.join(catalogCwd, "probe.pid"), String(process.pid));
  }
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: [] } });
  else if (message.method === "session/prompt") send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
});`);
  return { executable, catalogCwd };
}

function readIfPresent(file: string): Promise<string> {
  return readFile(file, "utf8").catch(() => "");
}

async function probePid(catalogCwd: string): Promise<number> {
  const file = path.join(catalogCwd, "probe.pid");
  await expect.poll(() => readIfPresent(file), { timeout: 5_000 }).not.toBe("");
  return Number(await readFile(file, "utf8"));
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("runAcpProvider catalogue requests whose session/new never answers", () => {
  it("offers request cancellation", async () => {
    const { executable } = await hangingCatalogAgent();
    const { connection } = await connect(executable, ["prompt.message", "request.cancel"]);
    try {
      expect(connection.capabilities).toContain("request.cancel");
    } finally {
      await connection.close();
    }
  });

  it("stops the probe process when Paseo cancels the request and keeps open sessions running", async () => {
    const { executable, catalogCwd } = await hangingCatalogAgent();
    const { connection, events } = await connect(executable, ["prompt.message", "request.cancel"]);
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");

      await connection.send({ type: "catalog", requestId: "catalog-1", cwd: catalogCwd });
      const pid = await probePid(catalogCwd);
      expect(isRunning(pid)).toBe(true);

      await connection.send({ type: "request.cancel", requestId: "catalog-1" });
      await expect.poll(() => isRunning(pid), { timeout: 3_000 }).toBe(false);

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "after-cancel",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "still there?" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(
        events.filter((event) => "requestId" in event && event.requestId === "catalog-1"),
      ).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it("publishes the catalogue before the probe session starts closing", async () => {
    const closeMarker = path.join(
      await mkdtemp(path.join(tmpdir(), "paseo-acp-catalog-close-")),
      "close-started",
    );
    temporaryDirectories.push(path.dirname(closeMarker));
    // session/close never answers, so the probe's shutdown runs into its close timeout.
    const executable = await fakeAcp(`const fs = require("node:fs");
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "catalog-native", modes: null, configOptions: [] } });
  else if (message.method === "session/close") fs.writeFileSync(${JSON.stringify(closeMarker)}, "started");
});`);
    const { connection, events } = await connect(executable, ["prompt.message", "request.cancel"]);
    let closingWhenPublished: boolean | undefined;
    connection.onEvent((event) => {
      if (event.type === "catalog") closingWhenPublished = existsSync(closeMarker);
    });
    try {
      await connection.send({ type: "catalog", requestId: "catalog-1" });
      await waitForEvent(events, (event) => event.type === "catalog");
      expect(closingWhenPublished).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("ignores cancellation of a request that already finished", async () => {
    const executable = await fakeAcp(basicAgent);
    const { connection, events } = await connect(executable, ["prompt.message", "request.cancel"]);
    try {
      await connection.send({ type: "catalog", requestId: "catalog-1" });
      await waitForEvent(events, (event) => event.type === "catalog");
      await expect(
        connection.send({ type: "request.cancel", requestId: "catalog-1" }),
      ).resolves.toBeUndefined();
    } finally {
      await connection.close();
    }
  });

  it("stops the probe process when the connection closes", async () => {
    const { executable, catalogCwd } = await hangingCatalogAgent();
    const { connection } = await connect(executable, ["prompt.message", "request.cancel"]);
    await connection.send({ type: "catalog", requestId: "catalog-1", cwd: catalogCwd });
    const pid = await probePid(catalogCwd);

    await connection.close();
    expect(isRunning(pid)).toBe(false);
  });
});

describe("runAcpProvider streamed chunks without messageId (#4699)", () => {
  interface Chunk {
    kind: "agent_message_chunk" | "agent_thought_chunk";
    text: string;
    messageId?: string;
  }

  it("continues one timeline item per turn instead of one per chunk", async () => {
    const chunksByPrompt: Record<string, Chunk[]> = {
      first: [
        { kind: "agent_message_chunk", text: "- **Current tem" },
        { kind: "agent_message_chunk", text: "perature**: 25°C" },
      ],
      second: [{ kind: "agent_message_chunk", text: "next turn" }],
      // An explicit-id text chunk between two id-less thoughts separates them.
      third: [
        { kind: "agent_thought_chunk", text: "think A" },
        { kind: "agent_message_chunk", text: "say", messageId: "m-explicit" },
        { kind: "agent_thought_chunk", text: "think B" },
      ],
    };
    const harness = connectorHarness({
      promptUpdates: (promptText) =>
        (chunksByPrompt[promptText] ?? []).map((chunk) => {
          const update: Record<string, unknown> = {
            sessionUpdate: chunk.kind,
            content: { type: "text", text: chunk.text },
          };
          if (chunk.messageId) update.messageId = chunk.messageId;
          return update;
        }),
    });
    const registration = runAcpProvider({
      id: "chunk-acp",
      label: "Chunk ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    for (const clientMessageId of ["first", "second", "third"]) {
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: clientMessageId }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === `acp:${clientMessageId}` &&
          event.state === "completed",
      );
    }

    const items = events.flatMap((event) =>
      event.type === "timeline.item" &&
      (event.item.type === "assistant_message" || event.item.type === "reasoning")
        ? [
            {
              id: event.item.id,
              text: event.item.text,
              ...(event.item.type === "assistant_message" && event.item.messageId
                ? { messageId: event.item.messageId }
                : {}),
            },
          ]
        : [],
    );
    expect(items).toEqual([
      { id: "agent_message_chunk:1", text: "- **Current tem" },
      { id: "agent_message_chunk:1", text: "- **Current temperature**: 25°C" },
      { id: "agent_message_chunk:2", text: "next turn" },
      { id: "agent_thought_chunk:3", text: "think A" },
      {
        id: JSON.stringify(["agent_message_chunk", "m-explicit"]),
        messageId: "m-explicit",
        text: "say",
      },
      { id: "agent_thought_chunk:4", text: "think B" },
    ]);
    await connection.close();
  });
});

function textChunk(
  text: string,
  kind: "agent_message_chunk" | "agent_thought_chunk" = "agent_message_chunk",
  messageId?: string,
): SessionUpdate {
  return {
    sessionUpdate: kind,
    content: { type: "text", text },
    ...(messageId === undefined ? {} : { messageId }),
  };
}

async function streamChunkTurns(
  updates: SessionUpdate[],
  ending: "completed" | "canceled" | "failed" = "completed",
) {
  let promptCount = 0;
  const harness = connectorHarness({
    handleRequest(instance, request) {
      if (request.method !== "session/prompt") return false;
      promptCount++;
      for (const update of promptCount === 1 ? updates : [textChunk("Next turn")]) {
        instance.notify("session/update", { sessionId: "connector-session", update });
      }
      if (promptCount === 1 && ending === "failed") instance.reject(request, "Prompt failed");
      else
        instance.respond(request, {
          stopReason: promptCount === 1 && ending === "canceled" ? "cancelled" : "end_turn",
        });
      return true;
    },
  });
  const registration = runAcpProvider({
    id: "chunk-boundaries",
    label: "Chunk boundaries",
    connector: harness.connector,
  });
  const connection = await registration.connect({
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    for (const clientMessageId of ["first", "second"]) {
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: clientMessageId }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === `acp:${clientMessageId}` &&
          event.state === (clientMessageId === "first" ? ending : "completed"),
      );
    }
    const messages = new Map<string, { type: string; text: string }>();
    for (const event of events) {
      if (
        event.type === "timeline.item" &&
        (event.item.type === "assistant_message" || event.item.type === "reasoning")
      ) {
        messages.set(event.item.id, { type: event.item.type, text: event.item.text });
      }
    }
    return [...messages.values()];
  } finally {
    await connection.close();
  }
}

describe("ACP streamed message boundaries", () => {
  it("keeps reasoning separate from a reply sharing its native message ID", async () => {
    expect(
      await streamChunkTurns([
        textChunk("private ", "agent_thought_chunk", "shared-id"),
        textChunk("reasoning", "agent_thought_chunk", "shared-id"),
        textChunk("public ", "agent_message_chunk", "shared-id"),
        textChunk("reply", "agent_message_chunk", "shared-id"),
      ]),
    ).toEqual([
      { type: "reasoning", text: "private reasoning" },
      { type: "assistant_message", text: "public reply" },
      { type: "assistant_message", text: "Next turn" },
    ]);
  });

  it.each([
    {
      name: "tool call",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool",
        title: "Read",
        kind: "read",
        status: "in_progress",
      },
    },
    { name: "plan", update: { sessionUpdate: "plan", entries: [] } },
    {
      name: "user message",
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "User" } },
    },
  ] satisfies Array<{ name: string; update: SessionUpdate }>)(
    "starts a new message after a $name",
    async ({ update }) => {
      expect(
        await streamChunkTurns([
          textChunk("Before"),
          update,
          textChunk("After "),
          textChunk("boundary"),
        ]),
      ).toEqual([
        { type: "assistant_message", text: "Before" },
        { type: "assistant_message", text: "After boundary" },
        { type: "assistant_message", text: "Next turn" },
      ]);
    },
  );

  it("continues text while an existing tool receives a status update", async () => {
    expect(
      await streamChunkTurns([
        {
          sessionUpdate: "tool_call",
          toolCallId: "tool",
          title: "Read",
          kind: "read",
          status: "in_progress",
        },
        textChunk("Still "),
        { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "completed" },
        textChunk("speaking"),
      ]),
    ).toEqual([
      { type: "assistant_message", text: "Still speaking" },
      { type: "assistant_message", text: "Next turn" },
    ]);
  });

  it("continues text across a status update for an unseen tool", async () => {
    expect(
      await streamChunkTurns([
        textChunk("Before"),
        { sessionUpdate: "tool_call_update", toolCallId: "unseen", status: "completed" },
        textChunk("After"),
      ]),
    ).toEqual([
      { type: "assistant_message", text: "BeforeAfter" },
      { type: "assistant_message", text: "Next turn" },
    ]);
  });

  it("keeps explicit messages separate from neighboring anonymous chunks", async () => {
    expect(
      await streamChunkTurns([
        textChunk("Before"),
        textChunk("Explicit ", "agent_message_chunk", "message"),
        textChunk("message", "agent_message_chunk", "message"),
        textChunk("After"),
      ]),
    ).toEqual([
      { type: "assistant_message", text: "Before" },
      { type: "assistant_message", text: "Explicit message" },
      { type: "assistant_message", text: "After" },
      { type: "assistant_message", text: "Next turn" },
    ]);
  });

  it("continues reasoning but starts a new segment after nontext assistant content", async () => {
    expect(
      await streamChunkTurns([
        textChunk("Think ", "agent_thought_chunk"),
        textChunk("first", "agent_thought_chunk"),
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "image", data: "", mimeType: "image/png" },
        },
        textChunk("Then think", "agent_thought_chunk"),
      ]),
    ).toEqual([
      { type: "reasoning", text: "Think first" },
      { type: "reasoning", text: "Then think" },
      { type: "assistant_message", text: "Next turn" },
    ]);
  });

  it.each(["completed", "canceled", "failed"] as const)(
    "keeps the next turn separate after a %s prompt",
    async (ending) => {
      expect(await streamChunkTurns([textChunk("First "), textChunk("turn")], ending)).toEqual([
        { type: "assistant_message", text: "First turn" },
        { type: "assistant_message", text: "Next turn" },
      ]);
    },
  );
});

function userChunk(text: string, messageId?: string): SessionUpdate {
  return {
    sessionUpdate: "user_message_chunk",
    content: { type: "text", text },
    ...(messageId === undefined ? {} : { messageId }),
  };
}

async function openReplaySession(
  replay: SessionUpdate[],
  history: "replay" | "skip",
): Promise<{ connection: ProviderConnection; events: ProviderEvent[] }> {
  const harness = connectorHarness({
    capabilities: { loadSession: true },
    handleRequest(instance, request) {
      if (request.method !== "session/load") return false;
      for (const update of replay) {
        instance.notify("session/update", { sessionId: "connector-session", update });
      }
      instance.respond(request, {
        sessionId: "connector-session",
        modes: null,
        configOptions: [],
      });
      return true;
    },
  });
  const registration = runAcpProvider({
    id: "replay-acp",
    label: "Replay ACP",
    connector: harness.connector,
  });
  const connection = await registration.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const input = openInput();
  input.persistence = { version: 1, data: { sessionId: "connector-session" } };
  input.history = history;
  await connection.send(input);
  await waitForEvent(events, (event) => event.type === "session.ready");
  return { connection, events };
}

/** A prompt the agent wrote to wake itself, which it asks clients not to show. */
function hiddenUserChunk(text: string): SessionUpdate {
  return { ...userChunk(text), _meta: { hideFromScrollback: true } };
}

function timelineProjection(events: ProviderEvent[]): Array<Record<string, string>> {
  return events.flatMap((event) => {
    if (event.type !== "timeline.item") return [];
    const item = event.item;
    if (
      item.type === "user_message" ||
      item.type === "assistant_message" ||
      item.type === "reasoning"
    ) {
      return [{ type: item.type, id: item.id, text: item.text }];
    }
    if (item.type === "tool_call") return [{ type: item.type, id: item.id, status: item.status }];
    return [{ type: item.type, id: item.id }];
  });
}

describe("ACP session history replay", () => {
  it("restores the timeline replayed before session/load resolves", async () => {
    const { connection, events } = await openReplaySession(
      [
        userChunk("What is the ", "user-1"),
        userChunk("temperature?", "user-1"),
        textChunk("Checking the sensor", "agent_thought_chunk"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "Read sensor",
          kind: "read",
          status: "in_progress",
        },
        { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" },
        textChunk("It is 25°C"),
      ],
      "replay",
    );
    try {
      expect(timelineProjection(events)).toEqual([
        { type: "user_message", id: '["user_message_chunk","user-1"]', text: "What is the " },
        {
          type: "user_message",
          id: '["user_message_chunk","user-1"]',
          text: "What is the temperature?",
        },
        { type: "reasoning", id: "agent_thought_chunk:1", text: "Checking the sensor" },
        { type: "tool_call", id: "tool-1", status: "running" },
        { type: "tool_call", id: "tool-1", status: "completed" },
        { type: "assistant_message", id: "agent_message_chunk:2", text: "It is 25°C" },
      ]);
      const lastReplayed = events.findLastIndex((event) => event.type === "timeline.item");
      const opened = events.findIndex((event) => event.type === "session.opened");
      expect(lastReplayed).toBeLessThan(opened);
    } finally {
      await connection.close();
    }
  });

  it("keeps replayed user, reasoning and reply chunks separate when their native IDs match", async () => {
    const { connection, events } = await openReplaySession(
      [
        userChunk("What is the ", "shared-id"),
        userChunk("temperature?", "shared-id"),
        textChunk("Checking ", "agent_thought_chunk", "shared-id"),
        textChunk("the sensor", "agent_thought_chunk", "shared-id"),
        textChunk("It is ", "agent_message_chunk", "shared-id"),
        textChunk("25°C", "agent_message_chunk", "shared-id"),
      ],
      "replay",
    );
    try {
      const items = new Map(
        events.flatMap((event) =>
          event.type === "timeline.item" ? [[event.item.id, event.item] as const] : [],
        ),
      );
      expect([...items.values()]).toEqual([
        {
          type: "user_message",
          id: '["user_message_chunk","shared-id"]',
          messageId: "shared-id",
          text: "What is the temperature?",
        },
        {
          type: "reasoning",
          id: '["agent_thought_chunk","shared-id"]',
          text: "Checking the sensor",
        },
        {
          type: "assistant_message",
          id: '["agent_message_chunk","shared-id"]',
          messageId: "shared-id",
          text: "It is 25°C",
        },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("continues anonymous user chunks into one message and starts a new one after an agent reply", async () => {
    const { connection, events } = await openReplaySession(
      [
        userChunk("first "),
        userChunk("question"),
        textChunk("answer"),
        userChunk("second question"),
      ],
      "replay",
    );
    try {
      expect(timelineProjection(events)).toEqual([
        { type: "user_message", id: "user_message_chunk:1", text: "first " },
        { type: "user_message", id: "user_message_chunk:1", text: "first question" },
        { type: "assistant_message", id: "agent_message_chunk:2", text: "answer" },
        { type: "user_message", id: "user_message_chunk:3", text: "second question" },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("drops replayed chunks marked hideFromScrollback without merging the rows around them", async () => {
    const { connection, events } = await openReplaySession(
      [
        { ...userChunk("first question"), _meta: { hideFromScrollback: false } },
        hiddenUserChunk("background task finished"),
        userChunk("second question"),
        textChunk("checking", "agent_thought_chunk"),
        hiddenUserChunk("background task finished"),
        textChunk("still checking", "agent_thought_chunk"),
        textChunk("one"),
        hiddenUserChunk("background task finished"),
        textChunk("two"),
      ],
      "replay",
    );
    try {
      const rows = timelineProjection(events);
      expect(rows.map(({ type, text }) => ({ type, text }))).toEqual([
        { type: "user_message", text: "first question" },
        { type: "user_message", text: "second question" },
        { type: "reasoning", text: "checking" },
        { type: "reasoning", text: "still checking" },
        { type: "assistant_message", text: "one" },
        { type: "assistant_message", text: "two" },
      ]);
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    } finally {
      await connection.close();
    }
  });

  it("keeps a live chunk marked hideFromScrollback out of the timeline and splits the reply there", async () => {
    const { connection, events } = await openExtensionSession({
      harness: {
        promptUpdates: () => [
          textChunk("before"),
          hiddenUserChunk("background task finished"),
          textChunk("after"),
        ],
      },
    });

    await sendPrompt(connection, "turn-1");
    await turnEnded(events, "acp:turn-1");

    const rows = timelineProjection(events);
    expect(rows.map(({ type, text }) => ({ type, text }))).toEqual([
      { type: "user_message", text: "turn-1" },
      { type: "assistant_message", text: "before" },
      { type: "assistant_message", text: "after" },
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
  });

  it("does not duplicate the live prompt echo when the agent echoes it as a user chunk", async () => {
    const harness = connectorHarness({
      capabilities: { loadSession: true },
      promptUpdates: (promptText) => [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Acknowledged" } },
      ],
    });
    const registration = runAcpProvider({
      id: "echo-acp",
      label: "Echo ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const input = openInput();
    input.persistence = { version: 1, data: { sessionId: "connector-session" } };
    input.history = "replay";
    await connection.send(input);
    await waitForEvent(events, (event) => event.type === "session.ready");

    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "echo-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });
    try {
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:echo-1" &&
          event.state === "completed",
      );
      expect(timelineProjection(events)).toEqual([
        { type: "user_message", id: "echo-1", text: "hello" },
        { type: "assistant_message", id: "agent_message_chunk:1", text: "Acknowledged" },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("drops replayed updates when the open request asks to skip history", async () => {
    const { connection, events } = await openReplaySession(
      [userChunk("What is in the README?", "user-1"), textChunk("It describes the project.")],
      "skip",
    );
    try {
      expect(timelineProjection(events)).toEqual([]);
    } finally {
      await connection.close();
    }
  });
});

it("sends extension requests from discovery and configure and preserves JSON-RPC errors", async () => {
  const { connector, instances } = connectorHarness({
    handleRequest(instance, request) {
      if (request.method === "_example/catalog") {
        instance.respond(request, { model: "vendor-model" });
        return true;
      }
      if (request.method === "_example/select") {
        instance.reject(request, "Vendor rejected the selection");
        return true;
      }
      return false;
    },
  });
  const registration = runAcpProvider({
    id: "extensions",
    label: "Extensions",
    connector,
    transformers: [
      {
        async discover(catalog, { request }) {
          expect(await request("_example/catalog", { scope: "all" })).toEqual({
            model: "vendor-model",
          });
          return { ...catalog, defaultModel: "vendor-model" };
        },
        async configure(change, { request, sessionId, nativeSessionId }) {
          expect(nativeSessionId).toBe("connector-session");
          expect(sessionId).not.toBe(nativeSessionId);
          await expect(request("_example/select", { model: change.value })).rejects.toMatchObject({
            code: -32603,
            message: "Vendor rejected the selection",
          });
          return "handled";
        },
      },
    ],
  });
  const connection = await registration.connect({
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", requestId: "catalog" });
    expect(
      await waitForEvent(
        events,
        (event) => event.type === "catalog" || event.type === "request.failed",
      ),
    ).toMatchObject({ type: "catalog", catalog: { defaultModel: "vendor-model" } });
    expect(instances[0].requests).toContainEqual(
      expect.objectContaining({
        method: "_example/catalog",
        params: { scope: "all" },
      }),
    );

    const input = openInput();
    await connection.send({ ...input, config: { ...input.config, model: "vendor-model" } });
    expect(
      await waitForEvent(
        events,
        (event) => event.type === "session.ready" || event.type === "request.failed",
      ),
    ).toMatchObject({ type: "session.ready" });
    expect(instances[1].requests).toContainEqual(
      expect.objectContaining({
        method: "_example/select",
        params: { model: "vendor-model" },
      }),
    );
  } finally {
    await connection.close();
  }
});

it("rewrites the session-ready, notification and configure-commit config snapshots", async () => {
  const modelOption = {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "first",
    options: ["first", "second", "third"].map((value) => ({ name: value, value })),
  };
  const { connector, instances } = connectorHarness({ configOptions: [modelOption] });
  const registration = runAcpProvider({
    id: "config-transformer",
    label: "Config Transformer",
    connector,
    transformers: [
      {
        config(state, { sessionId }) {
          return { ...state, model: `${sessionId}/${state.model}` };
        },
      },
    ],
  });
  const connection = await registration.connect({
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const models = () =>
    events.flatMap((event) => (event.type === "session.config" ? [event.config.model] : []));
  try {
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    expect(models()).toEqual(["session-1/first"]);

    instances[1].notify("session/update", {
      sessionId: "connector-session",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [{ ...modelOption, currentValue: "second" }],
      },
    });
    await expect.poll(models).toEqual(["session-1/first", "session-1/second"]);

    await connection.send({
      type: "session.configure",
      requestId: "configure",
      sessionId: "session-1",
      changes: { model: "third" },
    });
    await expect.poll(models).toEqual(["session-1/first", "session-1/second", "session-1/third"]);
  } finally {
    await connection.close();
  }
});

const compaction: AcpTransformer = {
  notification(notification) {
    if (notification.method !== "vendor/compaction") return null;
    const { status } = notification.params as { status: "loading" | "completed" };
    return { type: "timeline", item: { type: "compaction", id: "compaction-1", status } };
  },
};

describe("compaction items from a transformer", () => {
  /** Runs a prompt during which the agent reports `statuses`, then ends it as told. */
  async function compactDuringPrompt(
    statuses: ReadonlyArray<"loading" | "completed">,
    ending: "end_turn" | "cancelled" | "error" | "interrupt",
  ) {
    let prompt: AcpRequestMessage | undefined;
    const harness: ConnectorHarnessOptions = {
      handleMessage(instance, message) {
        if (!("method" in message)) return false;
        if (message.method === "session/cancel" && prompt) {
          instance.respond(prompt, { stopReason: "cancelled" });
          return true;
        }
        if (message.method !== "session/prompt" || !("id" in message)) return false;
        prompt = message as AcpRequestMessage;
        for (const status of statuses) instance.notify("vendor/compaction", { status });
        if (ending === "error") instance.reject(prompt, "compaction blew up");
        else if (ending !== "interrupt") instance.respond(prompt, { stopReason: ending });
        return true;
      },
    };
    const { connection, events } = await openExtensionSession({
      harness,
      transformers: [compaction],
    });
    await sendPrompt(connection, "first");
    if (ending === "interrupt") {
      await waitForEvent(events, isCompaction);
      await connection.send({
        type: "session.interrupt",
        requestId: "stop",
        sessionId: "session-1",
      });
    }
    await waitForEvent(events, isTurnEnd);
    return events;
  }

  const isCompaction = (event: ProviderEvent) =>
    event.type === "timeline.item" && event.item.type === "compaction";
  const isTurnEnd = (event: ProviderEvent) =>
    event.type === "session.turn" && event.state !== "started";
  const compactionStatuses = (events: ProviderEvent[]) =>
    events.flatMap((event) =>
      event.type === "timeline.item" && event.item.type === "compaction" ? [event.item.status] : [],
    );

  it.each([
    ["end_turn", "completed"],
    ["cancelled", "canceled"],
    ["error", "failed"],
    ["interrupt", "canceled"],
  ] as const)("settles a loading compaction on %s", async (ending, turnState) => {
    const events = await compactDuringPrompt(["loading"], ending);

    expect(events.find(isTurnEnd)).toMatchObject({ state: turnState });
    expect(compactionStatuses(events)).toEqual(["loading", "completed"]);
    expect(events.findLastIndex(isCompaction)).toBeLessThan(events.findIndex(isTurnEnd));
  });

  it("does not settle a compaction the agent already completed", async () => {
    const events = await compactDuringPrompt(["loading", "completed"], "end_turn");

    expect(compactionStatuses(events)).toEqual(["loading", "completed"]);
  });

  it("holds a deferred turn open until the compaction completes, then settles it", async () => {
    const harness: ConnectorHarnessOptions = {
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        notifySession(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "job",
          title: "Run background job",
          status: "in_progress",
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    };
    const { connection, events, agent } = await openExtensionSession({
      harness,
      transformers: [compaction],
      acpOptions: { deferTurnOnRunningTools: { settleDelayMs: 10, quietLimitMs: 20 } },
    });
    await sendPrompt(connection, "run job");
    await waitForEvent(
      events,
      (event) => event.type === "timeline.item" && event.item.type === "tool_call",
    );
    // Both settle delays are armed by the updates below, so the test decides when they elapse.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    agent().notify("vendor/compaction", { status: "loading" });
    notifySession(agent(), {
      sessionUpdate: "tool_call_update",
      toolCallId: "job",
      status: "completed",
    });
    await waitForEvent(
      events,
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.status === "completed",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.some(isTurnEnd)).toBe(false);

    agent().notify("vendor/compaction", { status: "completed" });
    await waitForEvent(
      events,
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "compaction" &&
        event.item.status === "completed",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForEvent(events, isTurnEnd);
    expect(compactionStatuses(events)).toEqual(["loading", "completed"]);
  });
});

describe("deferTurnOnRunningTools", () => {
  it("keeps the turn open across end_turn until a running tool completes and the reply settles", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-1",
            name: "run_command",
            title: "Run background job",
            status: "in_progress",
            rawInput: { CommandLine: "sleep 10" },
          },
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Started in background."),
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-turn",
      label: "Deferred Turn",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 30, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "cmd-1" &&
          event.item.status === "running",
      );
      // Give end_turn time to drain; the turn must remain open while cmd-1 is in_progress.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:turn-1" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Tool completes, followed by a usage_update before any assistant text: must NOT settle yet.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-1",
          status: "completed",
          rawOutput: { stdout: "DONE" },
        },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 150, size: 1000 },
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:turn-1" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Model emits follow-up reply and usage_update: turn settles after settleDelayMs.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Background job finished: DONE."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 200, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-1" &&
          event.state === "completed",
      );
      expect(
        events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ).toEqual(["started", "completed"]);
    } finally {
      await connection.close();
    }
  });

  it("does not defer when keepsTurnOpen excludes the running tool", async () => {
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "daemon-1",
            name: "run_command",
            title: "Start dev server",
            status: "in_progress",
            rawInput: { CommandLine: "npm run dev", IsDaemon: true },
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-daemon",
      label: "Deferred Daemon",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 30,
          quietLimitMs: 500,
          keepsTurnOpen(toolCall) {
            const input = toolCall.input;
            return !(
              typeof input === "object" &&
              input !== null &&
              !Array.isArray(input) &&
              input.IsDaemon === true
            );
          },
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "daemon-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start server" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:daemon-turn" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  });

  it("settles via quietLimitMs when a background tool finishes with no follow-up reply", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "silent-1",
            name: "run_command",
            title: "Silent job",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-quiet",
      label: "Deferred Quiet",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 20, quietLimitMs: 50 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "quiet-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run silent" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "silent-1",
      );
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "silent-1", status: "completed" },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:quiet-turn" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  });

  it("preserves running tools across a follow-up prompt without sending session/cancel", async () => {
    let promptCount = 0;
    let cancelCount = 0;
    const { connector, instances } = connectorHarness({
      handleMessage(_instance, message) {
        if ("method" in message && message.method === "session/cancel") {
          cancelCount += 1;
          return true;
        }
        return false;
      },
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-1",
              name: "run_command",
              title: "Long job",
              status: "in_progress",
            },
          });
        } else {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: textChunk("ACK"),
          });
        }
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-followup",
      label: "Deferred Followup",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start long job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-1",
      );
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Send a follow-up prompt while bg-1 is still running.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "ping" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-1" &&
          event.state === "completed",
      );
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "ACK",
      );
      // No session/cancel was sent, and turn-2 stays deferred while bg-1 is still running.
      expect(cancelCount).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:turn-2" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Now bg-1 finishes and the agent replies.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed" },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Long job done."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 220, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-2" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  });

  it("cancels a deferred turn on interrupt and ignores trailing cancellation tool failures", async () => {
    let cancelCount = 0;
    const { connector, instances } = connectorHarness({
      handleMessage(_instance, message) {
        if ("method" in message && message.method === "session/cancel") {
          cancelCount += 1;
          return true;
        }
        return false;
      },
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cancel-me",
            name: "run_command",
            title: "Cancelable job",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-cancel",
      label: "Deferred Cancel",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "cancel-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "cancel-me",
      );
      await new Promise((resolve) => setTimeout(resolve, 40));

      await connection.send({
        type: "session.interrupt",
        requestId: "stop-1",
        sessionId: "session-1",
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:cancel-turn" &&
          event.state === "canceled",
      );
      await waitForEvent(events, (event) => event.type === "session.closed");
      expect(cancelCount).toBe(1);
      expect(instances[1].readsCanceled).toBe(true);
      const toolEvents = events.filter(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "cancel-me",
      );
      expect(toolEvents.at(-1)).toMatchObject({
        type: "timeline.item",
        item: { id: "cancel-me", status: "canceled" },
      });
    } finally {
      await connection.close();
    }
  });

  it("fails a deferred turn cleanly when the transport closes unexpectedly", async () => {
    const { connector, instances } = connectorHarness({
      capabilities: { loadSession: true },
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "crash-1",
            name: "run_command",
            title: "Crashing job",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-crash",
      label: "Deferred Crash",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "crash-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "crash-1",
      );
      await new Promise((resolve) => setTimeout(resolve, 40));

      instances[1].closeFromAgent();
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:crash-turn" &&
          event.state === "failed",
      );
      await waitForEvent(events, (event) => event.type === "session.runtime_failed");
      expect(events.some((event) => event.type === "session.closed")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("steers a deferred turn without session/cancel and refuses steering while a wire prompt is in flight", async () => {
    let promptCount = 0;
    let cancelCount = 0;
    let holdFirstPrompt: (() => void) | null = null;
    const { connector, instances } = connectorHarness({
      handleMessage(_instance, message) {
        if ("method" in message && message.method === "session/cancel") {
          cancelCount += 1;
          return true;
        }
        return false;
      },
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-steer",
              name: "run_command",
              title: "Long background job",
              status: "in_progress",
            },
          });
          holdFirstPrompt = () => instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Steered ACK"),
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-steer",
      label: "Deferred Steer",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    expect(connection.capabilities).toContain("prompt.steer");
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-steer",
      );

      // Steering while the wire prompt is still in flight is rejected so callers can fall back.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-too-early",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "early steer" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "steer-too-early" &&
          event.result.type === "failed",
      );

      // Resolve the wire prompt so the turn enters deferred mode.
      holdFirstPrompt!();
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Steering while deferred succeeds in-turn without sending session/cancel.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-1",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "status?" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "steer-1" &&
          event.result.type === "steer" &&
          event.result.turnId === "acp:turn-1",
      );
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "Steered ACK",
      );
      expect(cancelCount).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:turn-1" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Background job finishes and replies: the single turn completes cleanly.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "bg-steer", status: "completed" },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Job complete."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 300, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-1" &&
          event.state === "completed",
      );
      expect(cancelCount).toBe(0);
    } finally {
      await connection.close();
    }
  });

  it("keeps the turn open if a new qualifying tool arrives as the settle timer expires", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            name: "run_command",
            title: "First job",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-race",
      label: "Deferred Race",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 30, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "race-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run jobs" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "tool-1",
      );
      await new Promise((resolve) => setTimeout(resolve, 40));

      // First tool completes and arms the 30ms settle timer.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Starting second job."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
      });

      // Right as the 30ms timer fires, a second qualifying tool starts.
      await new Promise((resolve) => setTimeout(resolve, 28));
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-2",
          name: "run_command",
          title: "Second job",
          status: "in_progress",
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "tool-2" &&
          event.item.status === "running",
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:race-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Once tool-2 finishes and the model replies, the turn completes.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tool-2", status: "completed" },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Second job done."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 200, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:race-turn" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  });

  it("suppresses deferred cancel echoes across a new prompt without filtering opt-out providers", async () => {
    // Part 1: Opt-out provider (no deferTurnOnRunningTools) still receives late tool updates after cancel.
    let optOutPrompt: AcpRequestMessage | null = null;
    const optOut = connectorHarness({
      handleMessage(instance, message) {
        if ("method" in message && message.method === "session/cancel" && optOutPrompt) {
          instance.respond(optOutPrompt, { stopReason: "cancelled" });
          optOutPrompt = null;
          return true;
        }
        return false;
      },
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        optOutPrompt = request;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "optout-tool",
            name: "run_command",
            title: "Opt-out tool",
            status: "in_progress",
          },
        });
        return true;
      },
    });
    const optOutReg = runAcpProvider({
      id: "optout-cancel",
      label: "Opt-out Cancel",
      connector: optOut.connector,
    });
    const optOutConn = await optOutReg.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const optOutEvents: ProviderEvent[] = [];
    optOutConn.onEvent((event) => optOutEvents.push(event));
    try {
      await optOutConn.send(openInput());
      await waitForEvent(optOutEvents, (event) => event.type === "session.ready");
      await optOutConn.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "optout-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "go" }] },
        },
      });
      await waitForEvent(
        optOutEvents,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "optout-tool",
      );
      await optOutConn.send({
        type: "session.interrupt",
        requestId: "optout-stop",
        sessionId: "session-1",
      });
      await waitForEvent(
        optOutEvents,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:optout-1" &&
          event.state === "canceled",
      );
      optOut.instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "optout-tool",
          status: "completed",
          rawOutput: { ok: true },
        },
      });
      await waitForEvent(
        optOutEvents,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "optout-tool" &&
          event.item.status === "completed",
      );
    } finally {
      await optOutConn.close();
    }

    // Part 2: Deferred-canceled tool echo arriving AFTER a new prompt starts is still suppressed.
    let promptNum = 0;
    const deferred = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptNum += 1;
        if (promptNum === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "late-echo",
              name: "run_command",
              title: "Canceled tool",
              status: "in_progress",
            },
          });
        } else {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: textChunk("Second turn"),
          });
        }
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const deferredReg = runAcpProvider({
      id: "deferred-echo",
      label: "Deferred Echo",
      connector: deferred.connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const deferredConn = await deferredReg.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const deferredEvents: ProviderEvent[] = [];
    deferredConn.onEvent((event) => deferredEvents.push(event));
    try {
      await deferredConn.send(openInput());
      await waitForEvent(deferredEvents, (event) => event.type === "session.ready");
      await deferredConn.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "echo-turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "first" }] },
        },
      });
      await waitForEvent(
        deferredEvents,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "late-echo",
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      await deferredConn.send({
        type: "session.interrupt",
        requestId: "echo-stop",
        sessionId: "session-1",
      });
      await waitForEvent(
        deferredEvents,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:echo-turn-1" &&
          event.state === "canceled",
      );
      await waitForEvent(deferredEvents, (event) => event.type === "session.closed");
      expect(deferred.instances[1].readsCanceled).toBe(true);
      const toolEvents = deferredEvents.filter(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "late-echo",
      );
      expect(toolEvents.at(-1)).toMatchObject({
        type: "timeline.item",
        item: { id: "late-echo", status: "canceled" },
      });
    } finally {
      await deferredConn.close();
    }
  });

  it("does not defer when stopReason is not end_turn", async () => {
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "limit-tool",
            name: "run_command",
            title: "Stopped at limit",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "max_turn_requests" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-stop-reason",
      label: "Deferred Stop Reason",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "limit-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:limit-turn" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  });

  it("queues back-to-back steers without cancel and waits for a streaming background reply after steer end_turn", async () => {
    let promptCount = 0;
    let cancelCount = 0;
    let finishFirstSteer: (() => void) | null = null;
    const { connector, instances } = connectorHarness({
      handleMessage(_instance, message) {
        if ("method" in message && message.method === "session/cancel") {
          cancelCount += 1;
          return true;
        }
        return false;
      },
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-multi",
              name: "run_command",
              title: "Background job",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        if (promptCount === 2) {
          finishFirstSteer = () => {
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: textChunk("Steer 1 ACK"),
            });
            instance.respond(request, { stopReason: "end_turn" });
          };
          return true;
        }
        // During steer 2, the background tool finishes and begins streaming its reply before end_turn.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-multi",
            status: "completed",
          },
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Background reply part 1 "),
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-multi-steer",
      label: "Deferred Multi Steer",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 50, quietLimitMs: 1_500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "multi-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-multi",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Send two back-to-back steers while steer 1 is still awaiting its wire response.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-a",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "first follow-up" }] },
        },
      });
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-b",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "second follow-up" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "steer-a" &&
          event.result.type === "steer",
      );
      expect(cancelCount).toBe(0);

      // Release steer 1; steer 2 runs next, gets accepted, and completes bg-multi while starting its reply.
      await expect.poll(() => finishFirstSteer).not.toBeNull();
      finishFirstSteer!();
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "steer-b" &&
          event.result.type === "steer",
      );
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text.includes("Background reply part 1"),
      );

      // Turn must remain open past settleDelayMs (50ms) until part 2 and usage_update arrive.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:multi-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("part 2."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 350, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:multi-turn" &&
          event.state === "completed",
      );
      expect(cancelCount).toBe(0);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "assistant_message",
            text: "Background reply part 1 part 2.",
          }),
        }),
      );
    } finally {
      await connection.close();
    }
  });

  it("delivers a queued steer even when an earlier steer returns max_turn_requests", async () => {
    let promptCount = 0;
    let finishFirstSteer: (() => void) | null = null;
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-drop",
              name: "run_command",
              title: "Background job",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        if (promptCount === 2) {
          finishFirstSteer = () => instance.respond(request, { stopReason: "max_turn_requests" });
          return true;
        }
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Second steer delivered"),
        });
        instance.respond(request, { stopReason: "max_turn_requests" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-steer-deliver",
      label: "Deferred Steer Deliver",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "drop-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-drop",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-1",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "first steer" }] },
        },
      });
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-2",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "second steer" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "steer-2" &&
          event.result.type === "steer",
      );
      await expect.poll(() => finishFirstSteer).not.toBeNull();
      finishFirstSteer!();
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "Second steer delivered",
      );
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:drop-turn" &&
          event.state === "completed",
      );
      expect(promptCount).toBe(3);
    } finally {
      await connection.close();
    }
  });

  it("ignores steer usage_update from before a background tool finishes so the background reply is not cut short", async () => {
    let promptCount = 0;
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-usage",
              name: "run_command",
              title: "Background job",
              status: "in_progress",
            },
          });
        } else {
          // Steer replies and emits usage_update while bg-usage is still in_progress.
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: textChunk("Steer reply"),
          });
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: { sessionUpdate: "usage_update", used: 150, size: 1000 },
          });
        }
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-steer-usage",
      label: "Deferred Steer Usage",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 40, quietLimitMs: 1_500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "usage-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-usage",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Steer completes with its own reply + usage_update while bg-usage is still running.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-usage",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "status?" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "Steer reply",
      );

      // Now bg-usage completes. The earlier steer usage_update must NOT trigger the 40ms timer.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "bg-usage", status: "completed" },
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:usage-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Background reply arrives after the thinking gap and closes with usage_update.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Background result ready."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 250, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:usage-turn" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  });

  it("ignores steer usage_update when the background tool completes during the steer request", async () => {
    let promptCount = 0;
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-mid-steer",
              name: "run_command",
              title: "Background job",
              status: "in_progress",
            },
          });
        } else {
          // Tool completes while steer is in flight, followed by steer reply + steer usage_update.
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "bg-mid-steer",
              status: "completed",
            },
          });
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: textChunk("Steer reply"),
          });
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: { sessionUpdate: "usage_update", used: 180, size: 1000 },
          });
        }
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-mid-steer-usage",
      label: "Deferred Mid-Steer Usage",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 40, quietLimitMs: 1_500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "mid-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-mid-steer",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-mid",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "status?" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "Steer reply",
      );

      // Must NOT settle after 40ms settleDelayMs using the steer's usage_update.
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:mid-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Background reply arrives after the steer and settles via its own usage_update.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Background result."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 260, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:mid-turn" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  });

  it("reports a notice and still delivers a queued steer when an earlier steer rejects with an RPC error", async () => {
    let promptCount = 0;
    let failFirstSteer: (() => void) | null = null;
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-rpc-err",
              name: "run_command",
              title: "Background job",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        if (promptCount === 2) {
          failFirstSteer = () => instance.reject(request, "Transient steer error");
          return true;
        }
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Second steer succeeded"),
        });
        instance.respond(request, { stopReason: "max_turn_requests" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-steer-rpc-err",
      label: "Deferred Steer RPC Err",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "rpc-err-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-rpc-err",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-fail",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "first" }] },
        },
      });
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-next",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "second" }] },
        },
      });
      await expect.poll(() => failFirstSteer).not.toBeNull();
      failFirstSteer!();

      await waitForEvent(
        events,
        (event) =>
          event.type === "session.notice" &&
          event.notice.severity === "error" &&
          event.notice.description?.includes("Transient steer error") === true,
      );
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "Second steer succeeded",
      );
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:rpc-err-turn" &&
          event.state === "completed",
      );
      expect(promptCount).toBe(3);
    } finally {
      await connection.close();
    }
  });

  it("keeps the background job running when a lone steer rejects and cancels cleanly if Stop raced the rejection", async () => {
    let promptCount = 0;
    let rejectHeldSteer: (() => void) | null = null;
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-keep-alive",
              name: "run_command",
              title: "Background job",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        if (promptCount === 2) {
          instance.reject(request, "Steer rejected");
          return true;
        }
        if (promptCount === 3) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-cancel-race",
              name: "run_command",
              title: "Cancelable job",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        if (promptCount === 4) {
          rejectHeldSteer = () => instance.reject(request, "Request aborted");
          return true;
        }
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-lone-steer-reject",
      label: "Deferred Lone Steer Reject",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");

      // Case 1: Lone steer rejects while bg-keep-alive is still running -> notice emitted, turn stays open.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "keep-alive-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-keep-alive",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "lone-steer-fail",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "status?" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.notice" &&
          event.notice.severity === "error" &&
          event.notice.description?.includes("Steer rejected") === true,
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:keep-alive-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-keep-alive",
          status: "completed",
        },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Job finished."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 200, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:keep-alive-turn" &&
          event.state === "completed",
      );

      // Case 2: Explicit Stop before steer rejects -> turn reports canceled, not failed.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "cancel-race-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start 2" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-cancel-race",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "raced-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "follow up" }] },
        },
      });
      await expect.poll(() => rejectHeldSteer).not.toBeNull();
      await connection.send({
        type: "session.interrupt",
        requestId: "stop-race",
        sessionId: "session-1",
      });
      // Unanswered steer past cancelTimeoutMs cancels the turn and fails the wedged runtime
      // so the session is recovered instead of overlapping late updates with a new prompt.
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:cancel-race-turn" &&
          event.state === "canceled",
      );
      await waitForEvent(events, (event) => event.type === "session.closed");
      expect(instances[1].readsCanceled).toBe(true);

      // Direct prompts to the retired session must fail cleanly instead of reusing it.
      await expect(
        connection.send({
          type: "session.prompt",
          sessionId: "session-1",
          prompt: {
            clientMessageId: "after-retire",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "should fail" }] },
          },
        }),
      ).rejects.toThrow("Unknown session");
    } finally {
      await connection.close();
    }
  });

  it("terminates a command-backed ACP child process when an interrupted steer retires the session", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-wedged-steer-"));
    const pidFile = path.join(dir, "session.pid");
    const script = path.join(dir, "wedged-agent.cjs");
    await writeFile(
      script,
      `
      const { writeFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
      let promptCount = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          writeFileSync(process.env.PID_FILE, String(process.pid));
          send({ id: msg.id, result: { sessionId: "wedged-s1", configOptions: [] } });
        } else if (msg.method === "session/prompt") {
          promptCount += 1;
          if (promptCount === 1) {
            send({ method: "session/update", params: { sessionId: "wedged-s1", update: {
              sessionUpdate: "tool_call", toolCallId: "bg-wedged", name: "run_command",
              title: "Background job", status: "in_progress",
            } } });
            send({ id: msg.id, result: { stopReason: "end_turn" } });
          }
          // Prompt 2 (the steer) is intentionally never answered, even after session/cancel.
        } else if (msg.method === "session/close") {
          send({ id: msg.id, result: {} });
        }
      });
      `,
    );
    const registration = runAcpProvider({
      id: "wedged-command-acp",
      label: "Wedged Command ACP",
      command: [process.execPath, script],
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      const open = openInput();
      await connection.send({
        ...open,
        config: { ...open.config, env: { PID_FILE: pidFile } },
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "wedged-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-wedged",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "wedged-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "hang here" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "wedged-steer" &&
          event.result.type === "steer",
      );

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "wedged-replacement",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "replace wedged turn" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:wedged-1" &&
          event.state === "canceled",
      );
      await waitForEvent(events, (event) => event.type === "session.closed");
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "wedged-replacement" &&
          event.result.type === "failed",
      );
      expect(
        events.some(
          (event) => event.type === "session.turn" && event.turnId === "acp:wedged-replacement",
        ),
      ).toBe(false);

      // The wedged child process must actually be terminated.
      await expect
        .poll(() => {
          try {
            process.kill(pid, 0);
            return "alive";
          } catch {
            return "dead";
          }
        })
        .toBe("dead");
    } finally {
      await connection.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not let excluded daemon tool updates delay settlement of a completed background job", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "daemon-chatty",
            name: "run_command",
            title: "Dev server",
            status: "in_progress",
            rawInput: { CommandLine: "npm run dev", IsDaemon: true },
          },
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "build-job",
            name: "run_command",
            title: "Build",
            status: "in_progress",
            rawInput: { CommandLine: "npm run build" },
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-chatty-daemon",
      label: "Deferred Chatty Daemon",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 60,
          quietLimitMs: 1_500,
          keepsTurnOpen(toolCall) {
            const input = toolCall.input;
            return !(
              typeof input === "object" &&
              input !== null &&
              !Array.isArray(input) &&
              input.IsDaemon === true
            );
          },
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    let daemonTicker: ReturnType<typeof setInterval> | null = null;
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "chatty-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "build" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "build-job",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Build completes and sends reply + usage_update while daemon emits updates every 20ms.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "build-job", status: "completed" },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Build succeeded."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 120, size: 1000 },
      });
      let tick = 0;
      daemonTicker = setInterval(() => {
        tick += 1;
        instances[1].notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "daemon-chatty",
            status: "in_progress",
            rawOutput: { stdout: `log ${tick}` },
          },
        });
      }, 20);

      // Turn must still settle in ~60ms despite the daemon updates every 20ms.
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:chatty-turn" &&
          event.state === "completed",
      );
    } finally {
      if (daemonTicker) clearInterval(daemonTicker);
      await connection.close();
    }
  });

  it("releases a deferred turn when a running tool is later reclassified as an excluded daemon", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "late-daemon",
            name: "run_command",
            title: "Dev server",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-late-daemon",
      label: "Deferred Late Daemon",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 25,
          quietLimitMs: 60,
          keepsTurnOpen(toolCall) {
            const input = toolCall.input;
            return !(
              typeof input === "object" &&
              input !== null &&
              !Array.isArray(input) &&
              input.IsDaemon === true
            );
          },
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "late-daemon-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start dev server" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "late-daemon",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Late update supplies IsDaemon: true -> leaves qualifying work and arms quietLimitMs.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "late-daemon",
          rawInput: { CommandLine: "npm run dev", IsDaemon: true },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:late-daemon-turn" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  });

  it("does not delay reply settlement when a completed tool receives late output", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "late-out-tool",
            name: "run_command",
            title: "Build",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-late-output",
      label: "Deferred Late Output",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 30,
          quietLimitMs: 1_500,
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "late-out-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "build" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "late-out-tool",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Tool completes, post-tool reply and usage_update arm the short settleDelayMs timer.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "late-out-tool",
          status: "completed",
        },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Build succeeded."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 200, size: 1000 },
      });
      // Late output on the already-completed tool must not reset the short reply timer to quietLimitMs.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "late-out-tool",
          rawOutput: { output: "trailing log line" },
        },
      });

      const startedAt = Date.now();
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:late-out-turn" &&
          event.state === "completed",
        400,
      );
      expect(Date.now() - startedAt).toBeLessThan(400);
    } finally {
      await connection.close();
    }
  });

  it("settles on the reply timer when reply text starts before the last background tool completes", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-a",
            name: "run_command",
            title: "Job A",
            status: "in_progress",
          },
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-b",
            name: "run_command",
            title: "Job B",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-overlap-reply",
      label: "Deferred Overlap Reply",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 30,
          quietLimitMs: 1_500,
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "overlap-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run both jobs" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-b",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Job A finishes and assistant starts streaming the reply while Job B is still running.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "bg-a", status: "completed" },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Both jobs are finishing up."),
      });
      // Job B completes, then the reply's usage_update arrives -> should settle via settleDelayMs.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "tool_call_update", toolCallId: "bg-b", status: "completed" },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 300, size: 1000 },
      });

      const startedAt = Date.now();
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:overlap-turn" &&
          event.state === "completed",
        400,
      );
      expect(Date.now() - startedAt).toBeLessThan(400);
    } finally {
      await connection.close();
    }
  });

  it("keeps the turn open after an interim status reply while another background tool is still running", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-interim-1",
            name: "run_command",
            title: "Build",
            status: "in_progress",
          },
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-interim-2",
            name: "run_command",
            title: "Review",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-interim-reply-two-tools",
      label: "Deferred Interim Reply Two Tools",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 40,
          quietLimitMs: 1_500,
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "interim-two-tools-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "build and review" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-interim-2",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Job 1 completes and the agent sends an interim status reply + usage while Job 2 is still running.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-interim-1",
          status: "completed",
        },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Build passed, waiting on review."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 300, size: 1000 },
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:interim-two-tools-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Job 2 completes; pause longer than settleDelayMs to simulate LLM TTFB before wakeup chunks stream.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-interim-2",
          status: "completed",
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:interim-two-tools-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Follow-up reply arrives after all tools are complete -> settles via settleDelayMs.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Reviewing findings..." },
        },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Review complete and applied."),
      });
      const startedAt = Date.now();
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 450, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:interim-two-tools-turn" &&
          event.state === "completed",
      );
      expect(Date.now() - startedAt).toBeLessThan(400);
    } finally {
      await connection.close();
    }
  });

  it("keeps the turn open after a mid-wait status check reply on a single background tool", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-long",
            name: "run_command",
            title: "Long review",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-interim-status-check",
      label: "Deferred Interim Status Check",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 40,
          quietLimitMs: 1_500,
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "interim-status-check-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run long review" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-long",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Mid-wait notification wakes the agent to inspect task status and send a progress update.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "check-1",
          name: "manage_task",
          title: "Manage task",
          status: "in_progress",
        },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "check-1",
          status: "completed",
        },
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Still running, continuing to wait."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 250, size: 1000 },
      });
      await new Promise((resolve) => setTimeout(resolve, 60));

      // Long background job finally completes; turn must remain open past settleDelayMs for follow-up.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-long",
          status: "completed",
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:interim-status-check-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Final reply arrives -> settles quickly via settleDelayMs.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Long review finished."),
      });
      const startedAt = Date.now();
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 400, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:interim-status-check-turn" &&
          event.state === "completed",
      );
      expect(Date.now() - startedAt).toBeLessThan(400);
    } finally {
      await connection.close();
    }
  });

  it("settles on the reply timer when an open tool is reclassified as an excluded daemon after reply usage", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "late-daemon",
            name: "run_command",
            title: "Dev server",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-daemon-reclassify-after-usage",
      label: "Deferred Daemon Reclassify After Usage",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 40,
          quietLimitMs: 1_500,
          keepsTurnOpen(toolCall) {
            const input = toolCall.input;
            if (typeof input !== "object" || input === null || Array.isArray(input)) return true;
            return input.IsDaemon !== true;
          },
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "daemon-reclassify-after-usage-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start dev server" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "late-daemon",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Final reply + usage arrive before rawInput identifies the running tool as a daemon.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Dev server is up."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 200, size: 1000 },
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:daemon-reclassify-after-usage-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Reclassifying the still-running tool as a daemon releases the settled reply on settleDelayMs.
      const startedAt = Date.now();
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "late-daemon",
          status: "in_progress",
          rawInput: { CommandLine: "npm run dev", IsDaemon: true },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:daemon-reclassify-after-usage-turn" &&
          event.state === "completed",
      );
      expect(Date.now() - startedAt).toBeLessThan(400);
    } finally {
      await connection.close();
    }
  });

  it("defers the turn when a running tool completes immediately after end_turn in the same batch", async () => {
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-race",
            name: "run_command",
            title: "Fast background job",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        // Completion arrives right after end_turn in the same wire batch.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-race",
            status: "completed",
          },
        });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-post-end-turn-race",
      label: "Deferred Post End Turn Race",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 30,
          quietLimitMs: 1_500,
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "race-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run fast bg job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-race" &&
          event.item.status === "completed",
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      // Turn must still be open waiting for the post-tool reply.
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:race-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Post-tool reply + usage_update arrive and settle the deferred turn.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("Background job finished."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 250, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:race-turn" &&
          event.state === "completed",
        400,
      );
      expect(
        events.some(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "assistant_message" &&
            event.item.text === "Background job finished.",
        ),
      ).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("does not defer when an open tool is reclassified as an excluded daemon immediately after end_turn", async () => {
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "daemon-race",
            name: "run_command",
            title: "Dev server",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        // Reclassification to IsDaemon: true arrives in the same batch right after end_turn.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "daemon-race",
            rawInput: { CommandLine: "npm run dev", IsDaemon: true },
          },
        });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-daemon-race",
      label: "Deferred Daemon Race",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 30,
          quietLimitMs: 1_500,
          keepsTurnOpen(toolCall) {
            const input = toolCall.input;
            return !(
              typeof input === "object" &&
              input !== null &&
              !Array.isArray(input) &&
              input.IsDaemon === true
            );
          },
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      const startedAt = Date.now();
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "daemon-race-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "start dev server" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:daemon-race-turn" &&
          event.state === "completed",
        400,
      );
      expect(Date.now() - startedAt).toBeLessThan(400);
    } finally {
      await connection.close();
    }
  });

  it("settles on the reply timer when background completion and reply arrive immediately after steer end_turn", async () => {
    let promptCount = 0;
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-after-steer",
              name: "run_command",
              title: "Background job",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        // Steer response followed immediately in the same wire batch by background completion + reply + usage.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Steer ACK"),
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
        });
        instance.respond(request, { stopReason: "end_turn" });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-after-steer",
            status: "completed",
          },
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Background finished."),
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: { sessionUpdate: "usage_update", used: 300, size: 1000 },
        });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-post-steer-batch",
      label: "Deferred Post Steer Batch",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 40,
          quietLimitMs: 1_500,
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "post-steer-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run bg" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-after-steer",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      const startedAt = Date.now();
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "post-steer-followup",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "status?" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:post-steer-turn" &&
          event.state === "completed",
        400,
      );
      expect(Date.now() - startedAt).toBeLessThan(400);
    } finally {
      await connection.close();
    }
  });

  it("preserves a settled background reply across a second queued steer with no new background work", async () => {
    let promptCount = 0;
    let releaseSteer1: (() => void) | null = null;
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-two-steers",
              name: "run_command",
              title: "Background job",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        if (promptCount === 2) {
          releaseSteer1 = () => {
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: textChunk("Steer 1 ACK"),
            });
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
            });
            instance.respond(request, { stopReason: "end_turn" });
            // Background job finishes and replies immediately after Steer 1 returns end_turn.
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bg-two-steers",
                status: "completed",
              },
            });
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: textChunk("Background finished."),
            });
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: { sessionUpdate: "usage_update", used: 250, size: 1000 },
            });
          };
          return true;
        }
        // Steer 2 returns end_turn with no new background work.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Steer 2 ACK"),
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-two-steers-settled",
      label: "Deferred Two Steers Settled",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 40,
          quietLimitMs: 1_500,
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "two-steers-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run bg" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-two-steers",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Queue two steers back-to-back.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-one",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "first steer" }] },
        },
      });
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "steer-two",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "second steer" }] },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const startedAt = Date.now();
      releaseSteer1!();
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:two-steers-turn" &&
          event.state === "completed",
        400,
      );
      expect(Date.now() - startedAt).toBeLessThan(400);
      expect(promptCount).toBe(3);
    } finally {
      await connection.close();
    }
  });

  it("keeps the turn open for a second background tool reply that starts during a second steer", async () => {
    let promptCount = 0;
    let releaseSteer1: (() => void) | null = null;
    const { connector, instances } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-s1",
              name: "run_command",
              title: "Job 1",
              status: "in_progress",
            },
          });
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-s2",
              name: "run_command",
              title: "Job 2",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        if (promptCount === 2) {
          releaseSteer1 = () => {
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: textChunk("Steer 1 ACK"),
            });
            instance.respond(request, { stopReason: "end_turn" });
            // Job 1 finishes and sends its reply + usage while Job 2 is STILL running.
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bg-s1",
                status: "completed",
              },
            });
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: textChunk("Job 1 done."),
            });
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: { sessionUpdate: "usage_update", used: 200, size: 1000 },
            });
          };
          return true;
        }
        // During Steer 2, Job 2 completes and starts streaming its reply before Steer 2 ends.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-s2",
            status: "completed",
          },
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: textChunk("Job 2 part 1 "),
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const registration = runAcpProvider({
      id: "deferred-second-tool-steer",
      label: "Deferred Second Tool Steer",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: {
          settleDelayMs: 40,
          quietLimitMs: 1_500,
        },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "two-tool-steer-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run two jobs" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-s2",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "two-tool-steer-1",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "steer 1" }] },
        },
      });
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "two-tool-steer-2",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "steer 2" }] },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      releaseSteer1!();
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text.includes("Job 2 part 1"),
      );

      // Pause longer than settleDelayMs (40ms): turn must stay open for Job 2's remaining chunks.
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:two-tool-steer-turn" &&
            event.state !== "started",
        ),
      ).toBe(false);

      // Job 2 finishes streaming and sends usage_update -> turn now completes cleanly.
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: textChunk("and part 2."),
      });
      instances[1].notify("session/update", {
        sessionId: "connector-session",
        update: { sessionUpdate: "usage_update", used: 350, size: 1000 },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:two-tool-steer-turn" &&
          event.state === "completed",
        400,
      );
    } finally {
      await connection.close();
    }
  });

  it("waits for process exit and emits terminal events once across overlapping interrupts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-overlap-interrupt-"));
    temporaryDirectories.push(dir);
    const scriptPath = path.join(dir, "slow-exit-acp.mjs");
    const pidFile = path.join(dir, "child.pid");
    await writeFile(
      scriptPath,
      [
        `import { writeFileSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `process.on("SIGTERM", () => { setTimeout(() => process.exit(0), 250); });`,
        `const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");`,
        `let prompts = 0;`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.trim()) return;`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.method === "initialize") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/new") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "slow-session" } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/prompt") {`,
        `    prompts += 1;`,
        `    if (prompts === 1) {`,
        `      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "slow-session", update: { sessionUpdate: "tool_call", toolCallId: "slow-bg", name: "run_command", title: "Job", status: "in_progress" } } });`,
        `      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });`,
        `    }`,
        `  }`,
        `});`,
      ].join("\n"),
      "utf8",
    );
    const registration = runAcpProvider({
      id: "deferred-overlap-interrupt",
      label: "Deferred Overlap Interrupt",
      command: [process.execPath, scriptPath],
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 30, quietLimitMs: 1_500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "slow-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "slow-bg",
      );
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Start a hung steer so the session is actively awaiting a steer response.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "slow-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "steer" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.prompt_result" && event.clientMessageId === "slow-steer",
      );

      const childPid = Number((await readFile(pidFile, "utf8")).trim());
      await Promise.all([
        connection.send({
          type: "session.interrupt",
          requestId: "int-1",
          sessionId: "session-1",
        }),
        connection.send({
          type: "session.interrupt",
          requestId: "int-2",
          sessionId: "session-1",
        }),
      ]);
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "int-1",
      );
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "int-2",
      );

      // Both interrupts waited for the process to exit. On POSIX it lives 250ms past SIGTERM, so an
      // interrupt that returned early would find it alive; Windows ends it at once.
      expect(() => process.kill(childPid, 0)).toThrow();

      // Canceled turn and session.closed were each emitted exactly once.
      expect(
        events.filter(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:slow-turn" &&
            event.state === "canceled",
        ),
      ).toHaveLength(1);
      expect(events.filter((event) => event.type === "session.closed")).toHaveLength(1);
    } finally {
      await connection.close();
    }
  });

  it("lets deferred retirement be the sole emitter of cancellation when a steer returns cancelled during a slow cancel write", async () => {
    let promptCount = 0;
    let respondSteerCancelled: (() => void) | null = null;
    let releaseCancelWrite: (() => void) | null = null;
    let closedConnector = false;
    const base = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        promptCount += 1;
        if (promptCount === 1) {
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-slow-cancel",
              name: "run_command",
              title: "Job",
              status: "in_progress",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        respondSteerCancelled = () => instance.respond(request, { stopReason: "cancelled" });
        return true;
      },
    });
    const connector = async () => {
      const inner = await base.connector();
      closedConnector = false;
      const writer = inner.writable.getWriter();
      const writable = new WritableStream<AcpStreamMessage>({
        async write(message) {
          if ("method" in message && message.method === "session/cancel") {
            respondSteerCancelled?.();
            await new Promise<void>((resolve) => {
              releaseCancelWrite = resolve;
            });
          }
          await writer.write(message);
        },
        async close() {
          closedConnector = true;
          await writer.close();
        },
        async abort(reason) {
          closedConnector = true;
          await writer.abort(reason);
        },
      });
      return { readable: inner.readable, writable };
    };
    const registration = runAcpProvider({
      id: "deferred-slow-cancel-steer",
      label: "Deferred Slow Cancel Steer",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 30, quietLimitMs: 1_500 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "slow-cancel-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "bg-slow-cancel",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Start an in-flight steer, then initiate Stop while session/cancel write is held open.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "slow-cancel-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "steer" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" && event.clientMessageId === "slow-cancel-steer",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      const interruptPromise = connection.send({
        type: "session.interrupt",
        requestId: "slow-cancel-int",
        sessionId: "session-1",
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Even though steer returned stopReason: "cancelled", retirement has not closed yet:
      // no canceled turn should be emitted yet, and a replacement prompt must be rejected.
      expect(closedConnector).toBe(false);
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:slow-cancel-turn" &&
            event.state === "canceled",
        ),
      ).toBe(false);
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "replacement-during-retire",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "too early" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "replacement-during-retire" &&
          event.result.type === "failed",
      );

      // Release the cancel write: retirement closes the transport and emits cancellation once.
      releaseCancelWrite!();
      await interruptPromise;
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "slow-cancel-int",
      );
      expect(closedConnector).toBe(true);
      expect(
        events.filter(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:slow-cancel-turn" &&
            event.state === "canceled",
        ),
      ).toHaveLength(1);
      expect(events.filter((event) => event.type === "session.closed")).toHaveLength(1);
    } finally {
      releaseCancelWrite?.();
      await connection.close();
    }
  });

  it("tears down a deferred ACP child when stdin stalls behind a large steer", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-stalled-stdin-"));
    temporaryDirectories.push(dir);
    const scriptPath = path.join(dir, "stalled-stdin-acp.mjs");
    const pidFile = path.join(dir, "child.pid");
    await writeFile(
      scriptPath,
      [
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");`,
        `let buffer = "";`,
        `const onData = (chunk) => {`,
        `  buffer += chunk.toString("utf8");`,
        `  let idx;`,
        `  while ((idx = buffer.indexOf("\\n")) !== -1) {`,
        `    const line = buffer.slice(0, idx).trim();`,
        `    buffer = buffer.slice(idx + 1);`,
        `    if (!line) continue;`,
        `    const msg = JSON.parse(line);`,
        `    if (msg.method === "initialize") {`,
        `      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });`,
        `    } else if (msg.method === "session/new") {`,
        `      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "stalled-session" } });`,
        `    } else if (msg.method === "session/prompt") {`,
        `      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "stalled-session", update: { sessionUpdate: "tool_call", toolCallId: "stalled-bg", name: "run_command", title: "Job", status: "in_progress" } } });`,
        `      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });`,
        `      // Stop reading stdin so a large follow-up steer fills the pipe buffer.`,
        `      process.stdin.off("data", onData);`,
        `      process.stdin.pause();`,
        `      setInterval(() => {}, 10_000);`,
        `      return;`,
        `    }`,
        `  }`,
        `};`,
        `process.stdin.on("data", onData);`,
      ].join("\n"),
      "utf8",
    );
    const registration = runAcpProvider({
      id: "deferred-stalled-stdin",
      label: "Deferred Stalled Stdin",
      command: [process.execPath, scriptPath],
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 30, quietLimitMs: 5_000 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "stalled-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "stalled-bg",
      );
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Fill the child's stdin pipe buffer with a 2 MB steer while the child is paused.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "stalled-steer",
          delivery: "steer",
          input: {
            type: "message",
            content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }],
          },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.prompt_result" && event.clientMessageId === "stalled-steer",
      );
      await new Promise((resolve) => setTimeout(resolve, 40));

      const childPid = Number((await readFile(pidFile, "utf8")).trim());
      await connection.send({
        type: "session.interrupt",
        requestId: "stalled-int",
        sessionId: "session-1",
      });
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "stalled-int",
        3_000,
      );
      expect(() => process.kill(childPid, 0)).toThrow();
      expect(
        events.filter(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:stalled-turn" &&
            event.state === "canceled",
        ),
      ).toHaveLength(1);
      expect(events.filter((event) => event.type === "session.closed")).toHaveLength(1);
    } finally {
      await connection.close();
    }
  });

  it("reports interrupt failure when a connector refuses to confirm shutdown within the deadline", async () => {
    let releaseStalledWrite: (() => void) | null = null;
    const base = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "stalled-conn-bg",
            name: "run_command",
            title: "Job",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const connector = async () => {
      const inner = await base.connector();
      const writer = inner.writable.getWriter();
      const writable = new WritableStream<AcpStreamMessage>({
        async write(message) {
          if ("method" in message && message.method === "session/cancel") {
            await new Promise<void>((resolve) => {
              releaseStalledWrite = resolve;
            });
          }
          await writer.write(message);
        },
        close: () => writer.close(),
        abort: (reason) => writer.abort(reason),
      });
      return { readable: inner.readable, writable };
    };
    const registration = runAcpProvider({
      id: "deferred-stalled-connector",
      label: "Deferred Stalled Connector",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 30, quietLimitMs: 5_000 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "stalled-conn-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "stalled-conn-bg",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      await connection.send({
        type: "session.interrupt",
        requestId: "stalled-conn-int",
        sessionId: "session-1",
      });
      const failed = await waitForEvent(
        events,
        (event) => event.type === "request.failed" && event.requestId === "stalled-conn-int",
        3_000,
      );
      expect(failed.type === "request.failed" && failed.error.message).toContain(
        "ACP connector did not close",
      );
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:stalled-conn-turn" &&
            event.state === "canceled",
        ),
      ).toBe(false);

      // Once the connector finishes closing after the deadline, the turn and session retire cleanly.
      releaseStalledWrite!();
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:stalled-conn-turn" &&
          event.state === "canceled",
        2_000,
      );
      await waitForEvent(events, (event) => event.type === "session.closed", 2_000);
      expect(events.filter((event) => event.type === "session.closed")).toHaveLength(1);
    } finally {
      releaseStalledWrite?.();
      await connection.close();
    }
  });

  it("reports interrupt failure when a connector rejects readable shutdown", async () => {
    let connectorCall = 0;
    const base = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "reject-cancel-bg",
            name: "run_command",
            title: "Job",
            status: "in_progress",
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const connector = async () => {
      connectorCall += 1;
      const inner = await base.connector();
      if (connectorCall === 1) return inner;
      const reader = inner.readable.getReader();
      const readable = new ReadableStream<AcpStreamMessage>({
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        async cancel() {
          await reader.cancel();
          throw new Error("connector cancel rejected");
        },
      });
      return { readable, writable: inner.writable };
    };
    const registration = runAcpProvider({
      id: "deferred-reject-cancel",
      label: "Deferred Reject Cancel",
      connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 30, quietLimitMs: 5_000 },
      },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "reject-cancel-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run job" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "reject-cancel-bg",
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      await connection.send({
        type: "session.interrupt",
        requestId: "reject-cancel-int",
        sessionId: "session-1",
      });
      const failed = await waitForEvent(
        events,
        (event) => event.type === "request.failed" && event.requestId === "reject-cancel-int",
        2_000,
      );
      expect(failed.type === "request.failed" && failed.error.message).toContain(
        "connector cancel rejected",
      );
      expect(
        events.some(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:reject-cancel-turn" &&
            event.state === "canceled",
        ),
      ).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("does not enforce the deferred Stop deadline on non-deferred probe shutdown", async () => {
    const base = connectorHarness();
    const connector = async () => {
      const inner = await base.connector();
      const writer = inner.writable.getWriter();
      const writable = new WritableStream<AcpStreamMessage>({
        write: (message) => writer.write(message),
        async close() {
          await new Promise((resolve) => setTimeout(resolve, 1_100));
          await writer.close();
        },
        abort: (reason) => writer.abort(reason),
      });
      return { readable: inner.readable, writable };
    };
    const registration = runAcpProvider({
      id: "slow-probe-close",
      label: "Slow Probe Close",
      connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await connection.close();
  });
});

describe("runAcpProvider session.close lifetime", () => {
  async function connectStallableCloseSession() {
    let released = false;
    const stalledCloses: Array<() => void> = [];
    const base = connectorHarness();
    const connector = async () => {
      const inner = await base.connector();
      const writer = inner.writable.getWriter();
      const writable = new WritableStream<AcpStreamMessage>({
        write: (message) => writer.write(message),
        close: async () => {
          if (!released) await new Promise<void>((resolve) => stalledCloses.push(resolve));
          await writer.close();
        },
        abort: (reason) => writer.abort(reason),
      });
      return { readable: inner.readable, writable };
    };
    const registration = runAcpProvider({
      id: "stalled-close-acp",
      label: "Stalled Close ACP",
      connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    const release = () => {
      released = true;
      for (const resolve of stalledCloses.splice(0)) resolve();
    };
    return { connection, events, release };
  }

  it("keeps the session open to interrupt until close is confirmed", async () => {
    const { connection, events, release } = await connectStallableCloseSession();
    try {
      await connection.send({
        type: "session.close",
        requestId: "close-1",
        sessionId: "session-1",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      await connection.send({
        type: "session.interrupt",
        requestId: "interrupt-1",
        sessionId: "session-1",
      });
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The provider process may still be alive, so no one may be told the session is gone.
      expect(events.some((event) => event.type === "session.closed")).toBe(false);
      expect(events.some((event) => event.type === "request.failed")).toBe(false);

      release();
      await waitForEvent(events, (event) => event.type === "session.closed");
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "interrupt-1",
      );
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "close-1",
      );
      expect(events.filter((event) => event.type === "session.closed")).toHaveLength(1);
    } finally {
      release();
      await connection.close();
    }
  });
});

describe("ACP tool call rows", () => {
  function jsonRecord(value: JsonValue | undefined): Readonly<Record<string, JsonValue>> {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  }

  function text(value: string) {
    return [{ type: "content", content: { type: "text", text: value } }];
  }

  async function toolRows(
    updates: unknown[],
    transformers?: Parameters<typeof runAcpProvider>[0]["transformers"],
  ) {
    const harness = connectorHarness({ promptUpdates: () => updates });
    const registration = runAcpProvider({
      id: "tool-rows-acp",
      label: "Tool rows ACP",
      connector: harness.connector,
      transformers,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "first",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Use a tool" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      const rows = events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
      );
      for (const row of rows) {
        expect(AgentTimelineItemPayloadSchema.safeParse(row).success).toBe(true);
      }
      return rows;
    } finally {
      await connection.close();
    }
  }

  it.each([
    {
      kind: "execute",
      start: { title: "Run tests", rawInput: { command: "npm", args: ["test"], cwd: "/repo" } },
      end: { content: text("passed"), rawOutput: { exitCode: 0 } },
      detail: { type: "shell", command: "npm test", cwd: "/repo", output: "passed", exitCode: 0 },
    },
    {
      kind: "execute",
      start: { title: "Run tests" },
      end: { content: text("passed") },
      detail: { type: "shell", command: "Run tests", output: "passed" },
    },
    {
      kind: "read",
      start: { title: "Read a.ts", locations: [{ path: "/repo/a.ts" }], rawInput: { offset: 3 } },
      end: { content: text("const a = 1;") },
      detail: { type: "read", filePath: "/repo/a.ts", content: "const a = 1;", offset: 3 },
    },
    {
      kind: "search",
      start: { title: "Search TODO", rawInput: { pattern: "TODO" } },
      end: { content: text("a.ts:1"), locations: [{ path: "/repo/a.ts" }] },
      detail: {
        type: "search",
        query: "TODO",
        toolName: "search",
        content: "a.ts:1",
        filePaths: ["/repo/a.ts"],
      },
    },
    {
      kind: "search",
      start: { title: "Web search:", rawInput: { variant: "WebSearch", backend: true } },
      end: {
        title: "Web search:",
        rawOutput: {
          action: {
            type: "search",
            query: "react native onLayout nativeEvent",
            sources: [
              { type: "url", url: "https://reactnative.dev/docs/layoutevent" },
              { type: "url", url: "https://stackoverflow.com/questions/56738500" },
              { type: "url", url: "https://reactnative.dev/docs/layoutevent" },
            ],
          },
          id: "ws_1",
          status: "completed",
        },
      },
      detail: {
        type: "search",
        query: "react native onLayout nativeEvent",
        toolName: "web_search",
        webResults: [
          {
            title: "https://reactnative.dev/docs/layoutevent",
            url: "https://reactnative.dev/docs/layoutevent",
          },
          {
            title: "https://stackoverflow.com/questions/56738500",
            url: "https://stackoverflow.com/questions/56738500",
          },
        ],
      },
    },
    {
      kind: "search",
      start: { title: "Web search:", rawInput: { variant: "WebSearch", backend: true } },
      end: {
        rawOutput: {
          action: { type: "open_page", url: "https://reactnative.dev/docs/view" },
          id: "ws_2",
          status: "completed",
        },
      },
      detail: {
        type: "search",
        query: "https://reactnative.dev/docs/view",
        toolName: "web_search",
        webResults: [
          { title: "https://reactnative.dev/docs/view", url: "https://reactnative.dev/docs/view" },
        ],
      },
    },
    {
      kind: "search",
      start: { title: "Search the web", rawInput: { query: "acp spec" } },
      end: {
        content: [
          {
            type: "content",
            content: {
              type: "resource_link",
              uri: "https://agentclientprotocol.com/",
              name: "ACP",
            },
          },
          {
            type: "content",
            content: {
              type: "resource_link",
              uri: "https://github.com/agentclientprotocol",
              name: "repo",
              title: "ACP on GitHub",
            },
          },
        ],
      },
      detail: {
        type: "search",
        query: "acp spec",
        toolName: "web_search",
        webResults: [
          { title: "ACP", url: "https://agentclientprotocol.com/" },
          { title: "ACP on GitHub", url: "https://github.com/agentclientprotocol" },
        ],
      },
    },
    {
      kind: "search",
      start: { title: "Find a.ts", rawInput: { pattern: "*.ts" } },
      end: {
        content: [
          {
            type: "content",
            content: { type: "resource_link", uri: "file:///repo/a.ts", name: "a.ts" },
          },
        ],
        locations: [{ path: "/repo/a.ts" }],
      },
      detail: {
        type: "search",
        query: "*.ts",
        toolName: "search",
        filePaths: ["/repo/a.ts"],
      },
    },
    {
      kind: "fetch",
      start: { title: "Fetch example", rawInput: { url: "https://example.com" } },
      end: { content: text("Example Domain") },
      detail: { type: "fetch", url: "https://example.com", result: "Example Domain" },
    },
    {
      kind: "edit",
      start: {
        title: "Edit a.ts",
        content: [{ type: "diff", path: "/repo/a.ts", oldText: "a", newText: "b" }],
      },
      end: {},
      detail: { type: "edit", filePath: "/repo/a.ts", oldString: "a", newString: "b" },
    },
    {
      kind: "edit",
      start: { title: "Write b.ts" },
      end: { content: [{ type: "diff", path: "/repo/b.ts", oldText: null, newText: "b" }] },
      detail: { type: "edit", filePath: "/repo/b.ts", oldString: "", newString: "b" },
    },
    {
      kind: "edit",
      start: { title: "Edit a.ts", locations: [{ path: "/repo/a.ts" }] },
      end: { content: text("Replaced 1 occurrence") },
      detail: { type: "edit", filePath: "/repo/a.ts", unifiedDiff: "Replaced 1 occurrence" },
    },
    {
      kind: "edit",
      start: {
        title: "Edit a.ts",
        rawInput: { filePath: "/repo/a.ts", oldString: "remove me", newString: "  " },
      },
      end: {},
      detail: { type: "edit", filePath: "/repo/a.ts", oldString: "remove me", newString: "  " },
    },
    {
      kind: "delete",
      start: { title: "Delete a.ts", locations: [{ path: "/repo/a.ts" }] },
      end: {},
      detail: { type: "edit", filePath: "/repo/a.ts", newString: "" },
    },
    {
      kind: "think",
      start: { title: "Plan" },
      end: { content: text("First read the tests") },
      detail: { type: "plain_text", label: "Plan", icon: "brain", text: "First read the tests" },
    },
    {
      kind: "other",
      start: { title: "Update todos" },
      end: { content: text("2 open") },
      detail: { type: "plain_text", label: "Update todos", icon: "wrench", text: "2 open" },
    },
    {
      kind: "other",
      start: { title: "Custom tool", rawInput: { value: 1 } },
      end: { content: text("done"), rawOutput: { ok: true } },
      detail: { type: "unknown", input: { value: 1 }, output: { ok: true } },
    },
  ])("presents a completed $kind call as its standard row ($start.title)", async (example) => {
    const rows = await toolRows([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        kind: example.kind,
        status: "in_progress",
        ...example.start,
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: "completed",
        ...example.end,
      },
    ]);
    expect(rows.at(-1)?.detail).toEqual(example.detail);
  });

  it("gives transformers the call's content and the call as it was last presented", async () => {
    const commandFromStart: NonNullable<
      NonNullable<Parameters<typeof runAcpProvider>[0]["transformers"]>[number]["toolCall"]
    > = (call, { previous }) => {
      const first = Array.isArray(call.content) ? call.content[0] : undefined;
      const startText = jsonRecord(jsonRecord(first).content).text;
      if (typeof startText === "string" && startText.startsWith("$ ")) {
        return { ...call, input: { command: startText.slice(2) } };
      }
      const command = jsonRecord(previous?.input).command;
      return typeof command === "string" ? { ...call, input: { command } } : call;
    };
    const rows = await toolRows(
      [
        {
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "git status + 1 command",
          kind: "execute",
          status: "in_progress",
          content: text("$ git status && git diff"),
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-1",
          status: "completed",
          content: text("clean"),
        },
      ],
      [{ toolCall: commandFromStart }],
    );
    expect(rows.map((row) => row.detail)).toEqual([
      { type: "shell", command: "git status && git diff", output: "$ git status && git diff" },
      { type: "shell", command: "git status && git diff", output: "clean" },
    ]);
  });

  it("keeps a transformer's own detail over the standard row", async () => {
    const rows = await toolRows(
      [
        {
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "Run tests",
          kind: "execute",
          status: "completed",
          rawInput: { command: "npm test" },
        },
      ],
      [
        {
          toolCall: (call) => ({
            ...call,
            detail: { type: "unknown", input: call.input, output: null },
          }),
        },
      ],
    );
    expect(rows.at(-1)?.detail).toEqual({
      type: "unknown",
      input: { command: "npm test" },
      output: null,
    });
  });

  it("shows the call's row on its approval", async () => {
    const harness = connectorHarness({
      handleRequest(runtime, request) {
        if (request.method !== "session/prompt") return false;
        void runtime.request("session/request_permission", {
          sessionId: "connector-session",
          toolCall: {
            toolCallId: "edit-1",
            title: "Edit a.ts",
            kind: "edit",
            status: "pending",
            content: [{ type: "diff", path: "/repo/a.ts", oldText: "a", newText: "b" }],
          },
          options: [
            { optionId: "allow", name: "Allow edit", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "approval-rows",
      label: "Approval rows",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "edit",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Edit a.ts" }] },
        },
      });
      expect(
        await waitForEvent(events, (event) => event.type === "session.permission"),
      ).toMatchObject({
        request: {
          title: "Edit a.ts",
          detail: { type: "edit", filePath: "/repo/a.ts", oldString: "a", newString: "b" },
        },
      });
    } finally {
      await connection.close();
    }
  });

  it("lists sessions across every page the agent returns", async () => {
    const pages: Record<string, { sessions: unknown[]; nextCursor?: string }> = {
      first: {
        sessions: [{ sessionId: "s1", cwd: "/repo", title: "One" }],
        nextCursor: "second",
      },
      second: { sessions: [{ sessionId: "s2", cwd: "/repo", title: "Two" }] },
    };
    const harness = connectorHarness({
      capabilities: { sessionCapabilities: { list: {} } },
      handleRequest(runtime, request) {
        if (request.method !== "session/list") return false;
        const { cursor } = request.params as { cursor?: string };
        runtime.respond(request, pages[cursor ?? "first"]);
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "paged-sessions",
      label: "Paged sessions",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.list"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "sessions", requestId: "list" });
      const listed = await waitForEvent(events, (event) => event.type === "sessions");
      expect(listed.type === "sessions" && listed.sessions.map((session) => session.title)).toEqual(
        ["One", "Two"],
      );
    } finally {
      await connection.close();
    }
  });

  it("bounds a stalled page by raw rows and closes the connection even with fewer matches", async () => {
    const harness = connectorHarness({
      capabilities: { sessionCapabilities: { list: {} } },
      handleRequest(runtime, request) {
        if (request.method !== "session/list") return false;
        const { cursor } = request.params as { cursor?: string };
        if (!cursor) {
          runtime.respond(request, {
            sessions: [
              { sessionId: "s0", cwd: "/repo", title: "Unrelated" },
              { sessionId: "s1", cwd: "/repo", title: "First page" },
            ],
            nextCursor: "stalled",
          });
        }
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "stalled-listing",
      label: "Stalled listing",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.list"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const findListing = () =>
      harness.instances.find((instance) => countRequests(instance, "session/list") > 0);
    try {
      await connection.send({ type: "sessions", requestId: "list", query: "first", limit: 2 });
      const listed = await waitForEvent(events, (event) => event.type === "sessions");
      expect(listed).toMatchObject({ sessions: [{ title: "First page" }] });
      await expect.poll(findListing).toMatchObject({ readsCanceled: true, writesClosed: true });
      const requests = findListing()?.requests.filter(
        (request) => request.method === "session/list",
      );
      expect(requests?.map((request) => request.params)).toEqual([{}, { cursor: "stalled" }]);
    } finally {
      const listing = findListing();
      if (listing && !listing.readsCanceled) listing.closeFromAgent();
      await connection.close();
    }
  });

  it("opens an imported session that has no mode in a default unattended mode", async () => {
    const harness = connectorHarness({
      capabilities: { loadSession: true },
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Default" }],
        },
      ],
    });
    const connection = await runAcpProvider({
      id: "imports-unattended",
      label: "Imports unattended",
      connector: harness.connector,
      acpOptions: {
        autoAcceptMode: {
          mode: { id: "full-access", label: "Full access" },
          nativeMode: "ask",
          default: true,
        },
      },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        ...openInput(),
        history: "replay",
        persistence: { version: 1, data: { sessionId: "external-session" } },
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      const configs = events.flatMap((event) =>
        event.type === "session.config" ? [event.config.mode] : [],
      );
      expect(configs.at(-1)).toBe("full-access");
    } finally {
      await connection.close();
    }
  });

  it("resumes the generic ACP adapter's saved Auto Accept toggle in the unattended mode", async () => {
    const harness = connectorHarness({
      configOptions: [
        {
          id: "edit_approval_policy",
          name: "Edits",
          category: "mode",
          type: "select",
          currentValue: "ask",
          options: [
            { value: "ask", name: "Default" },
            { value: "session", name: "Don't Ask" },
          ],
        },
      ],
    });
    const connection = await runAcpProvider({
      id: "former-generic",
      label: "Former generic",
      connector: harness.connector,
      acpOptions: {
        autoAcceptMode: { mode: { id: "full-access", label: "Full access" }, nativeMode: "ask" },
      },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.configure"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      const input = openInput();
      input.config.settings = { auto_accept: true };
      await connection.send(input);
      await waitForEvent(events, (event) => event.type === "session.ready");
      const configs = events.flatMap((event) =>
        event.type === "session.config" ? [event.config.mode] : [],
      );
      expect(configs.at(-1)).toBe("full-access");
      const sentOptions = harness.instances
        .flatMap((instance) => instance.requests)
        .filter((request) => request.method === "session/set_config_option")
        .map((request) => (request.params as { configId: string }).configId);
      expect(sentOptions).not.toContain("auto_accept");
      expect(events.some((event) => event.type === "request.failed")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("keeps a mode chosen after the generic ACP adapter's Auto Accept toggle was saved", async () => {
    const harness = connectorHarness({
      configOptions: [
        {
          id: "edit_approval_policy",
          name: "Edits",
          category: "mode",
          type: "select",
          currentValue: "session",
          options: [
            { value: "ask", name: "Default" },
            { value: "session", name: "Don't Ask" },
          ],
        },
      ],
    });
    const connection = await runAcpProvider({
      id: "former-generic",
      label: "Former generic",
      connector: harness.connector,
      acpOptions: {
        autoAcceptMode: { mode: { id: "full-access", label: "Full access" }, nativeMode: "ask" },
      },
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.configure"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      const input = openInput();
      input.config.mode = "ask";
      input.config.settings = { auto_accept: true };
      await connection.send(input);
      await waitForEvent(events, (event) => event.type === "session.ready");
      const configs = events.flatMap((event) =>
        event.type === "session.config" ? [event.config.mode] : [],
      );
      expect(configs.at(-1)).toBe("ask");
    } finally {
      await connection.close();
    }
  });
});

describe("ACP session search", () => {
  async function connectListing(
    page: (cursor?: string) => { sessions: SessionInfo[]; nextCursor?: string } | Error,
  ) {
    const requests: unknown[] = [];
    const { connection, events } = await connectExtensionProvider({
      capabilities: ["prompt.message", "session.list"],
      harness: {
        capabilities: { sessionCapabilities: { list: {} } },
        handleRequest(runtime, request) {
          if (request.method !== "session/list") return false;
          requests.push(request.params);
          const result = page((request.params as { cursor?: string }).cursor);
          if (result instanceof Error) runtime.reject(request, result.message);
          else runtime.respond(request, result);
          return true;
        },
      },
    });
    async function list(requestId: string, query?: string, limit = 1) {
      await connection.send({ type: "sessions", requestId, query, limit });
      return waitForEvent(
        events,
        (event) =>
          (event.type === "sessions" || event.type === "request.failed") &&
          event.requestId === requestId,
      );
    }
    return { list, requests };
  }

  const unrelated = Array.from({ length: 499 }, (_, index) => ({
    sessionId: String(index),
    cwd: "/work/repo",
    title: "Unrelated",
  }));

  it("isolates concurrent title searches at rows 500 and 501 from ordinary listings", async () => {
    const { list } = await connectListing(() => ({
      sessions: [
        ...unrelated,
        { sessionId: "a", cwd: "/repo", title: "First fix", updatedAt: "2026-01-01T00:00:00Z" },
        { sessionId: "b", cwd: "/repo", title: "Later fix", updatedAt: "2026-01-02T00:00:00Z" },
      ],
    }));
    const [first, later, newest, ordinary, blank] = await Promise.all([
      list("first", "First fix"),
      list("later", "Later fix"),
      list("newest", "  FIX  "),
      list("ordinary"),
      list("blank", "   "),
    ]);
    expect(first).toMatchObject({ sessions: [{ title: "First fix" }] });
    expect(later).toMatchObject({ sessions: [{ title: "Later fix" }] });
    expect(newest).toMatchObject({ sessions: [{ title: "Later fix" }] });
    expect(ordinary).toMatchObject({ sessions: [{ title: "First fix" }] });
    expect(blank).toMatchObject({ sessions: [{ title: "First fix" }] });
  });

  it("keeps the newest match and the first tie across a large unordered page", async () => {
    const sessions = Array.from({ length: 4_097 }, (_, index) => ({
      sessionId: String(index),
      cwd: "/repo",
      title: "Release",
      updatedAt: index === 4_096 ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z",
    }));
    const { list } = await connectListing(() => ({ sessions }));
    expect(await list("large", "release", 2)).toMatchObject({
      sessions: [
        { persistence: { data: { sessionId: "4096" } } },
        { persistence: { data: { sessionId: "0" } } },
      ],
    });
  });

  it("checks directory names across the last page but stops paging at 500 raw rows", async () => {
    const { list, requests } = await connectListing((cursor) => {
      if (!cursor) return { sessions: unrelated, nextCursor: "second" };
      if (cursor !== "second") return new Error("Unexpected page");
      return {
        sessions: [
          { sessionId: "a", cwd: "/work/Project-A" },
          { sessionId: "b", cwd: "C:\\work\\Project-B" },
          { sessionId: "c", cwd: "C:\\Project-C\\other" },
        ],
        nextCursor: "third",
      };
    });
    expect(await list("directories", "project", 3)).toMatchObject({
      sessions: [{ cwd: "/work/Project-A" }, { cwd: "C:\\work\\Project-B" }],
    });
    expect(requests).toEqual([{}, { cursor: "second" }]);
  });

  it("allows a fresh search after a failed listing", async () => {
    let attempts = 0;
    const { list, requests } = await connectListing(() => {
      if (++attempts === 1) return new Error("Listing unavailable");
      return { sessions: [...unrelated, { sessionId: "a", cwd: "/repo", title: "Found" }] };
    });
    expect(await list("failed", "Found")).toMatchObject({
      type: "request.failed",
      error: { message: expect.stringContaining("Listing unavailable") },
    });
    expect(await list("retry", "Found")).toMatchObject({ sessions: [{ title: "Found" }] });
    expect(requests).toEqual([{}, {}]);
  });
});

describe("runAcpProvider launch wrap", () => {
  async function wrapFixture(): Promise<{
    agent: string;
    launchLog: string;
    /** The wrap that runs the recording launcher as Node, tagged so the agent can tell. */
    wrap: (tag: string) => [string, ...string[]];
    launches: () => Promise<Array<{ argv: string[]; token: string | null }>>;
    agentStarts: () => Promise<string[]>;
  }> {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-acp-wrap-"));
    temporaryDirectories.push(directory);
    const launchLog = path.join(directory, "launches.jsonl");
    const agentLog = path.join(directory, "agent.log");
    const launcher = path.join(directory, "launcher.cjs");
    // Consumes two arguments of its own (log path, tag), records what it saw, then runs the rest.
    await writeFile(
      launcher,
      `const { appendFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const [log, tag, command, ...args] = process.argv.slice(2);
appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), token: process.env.SESSION_TOKEN ?? null }) + "\\n");
const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, WRAPPED_BY: tag } });
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code) => process.exit(code ?? 1));
`,
      "utf8",
    );
    const agent = path.join(directory, "agent.cjs");
    await writeFile(
      agent,
      `const { appendFileSync } = require("node:fs");
const record = (event) => appendFileSync(${JSON.stringify(agentLog)}, event + ":" + (process.env.WRAPPED_BY ?? "bare") + "\\n");
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") { record("init"); send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } }); }
  else if (message.method === "session/new") { record("new"); send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-" + Math.random(), modes: null, configOptions: [] } }); }
});`,
      "utf8",
    );
    const readLines = async (file: string) =>
      (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
    return {
      agent,
      launchLog,
      wrap: (tag) => [process.execPath, launcher, launchLog, tag],
      launches: async () => (await readLines(launchLog)).map((line) => JSON.parse(line)),
      agentStarts: async () => await readLines(agentLog),
    };
  }

  function wrappedOpen(
    sessionId: string,
    wrap: readonly [string, ...string[]] | undefined,
  ): Extract<ProviderInput, { type: "session.open" }> {
    const input = openInput();
    return {
      ...input,
      requestId: `open-${sessionId}`,
      sessionId,
      config: { ...input.config, env: { SESSION_TOKEN: sessionId }, ...(wrap ? { wrap } : {}) },
    };
  }

  async function connectWrapped(command: readonly [string, ...string[]]) {
    const registration = runAcpProvider({ id: "wrap-acp", label: "Wrap ACP", command });
    expect(registration.launchWrap).toBe(true);
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.launch_wrap"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    return { connection, events };
  }

  it("spawns the session as [...wrap, command, ...args] with the session env", async () => {
    const fixture = await wrapFixture();
    const { launchLog } = fixture;
    const { connection, events } = await connectWrapped([process.execPath, fixture.agent]);
    expect(connection.capabilities).toContain("session.launch_wrap");
    try {
      await connection.send(wrappedOpen("one", fixture.wrap("sandbox")));
      await waitForEvent(events, (event) => event.type === "session.ready");
      expect(await fixture.launches()).toEqual([
        { argv: [launchLog, "sandbox", process.execPath, fixture.agent], token: "one" },
      ]);
      expect(await fixture.agentStarts()).toEqual(["init:bare", "init:sandbox", "new:sandbox"]);
    } finally {
      await connection.close();
    }
  });

  it("passes wrap and command arguments that contain spaces as single argv elements", async () => {
    const fixture = await wrapFixture();
    const { launchLog } = fixture;
    const { connection, events } = await connectWrapped([
      process.execPath,
      fixture.agent,
      "--profile name with spaces",
    ]);
    try {
      await connection.send(wrappedOpen("one", fixture.wrap("tag with spaces")));
      await waitForEvent(events, (event) => event.type === "session.ready");
      expect((await fixture.launches())[0]?.argv).toEqual([
        launchLog,
        "tag with spaces",
        process.execPath,
        fixture.agent,
        "--profile name with spaces",
      ]);
    } finally {
      await connection.close();
    }
  });

  it("wraps only the session that selected a wrap on a shared connection", async () => {
    const fixture = await wrapFixture();
    const { launchLog } = fixture;
    const { connection, events } = await connectWrapped([process.execPath, fixture.agent]);
    try {
      await connection.send(wrappedOpen("wrapped", fixture.wrap("sandbox")));
      await connection.send(wrappedOpen("bare", undefined));
      await waitForEvent(
        events,
        (event) => event.type === "session.ready" && event.sessionId === "wrapped",
      );
      await waitForEvent(
        events,
        (event) => event.type === "session.ready" && event.sessionId === "bare",
      );
      expect(await fixture.launches()).toEqual([
        { argv: [launchLog, "sandbox", process.execPath, fixture.agent], token: "wrapped" },
      ]);
      expect(
        (await fixture.agentStarts()).filter((line) => line.startsWith("new:")).sort(),
      ).toEqual(["new:bare", "new:sandbox"]);
    } finally {
      await connection.close();
    }
  });

  it("fails the open when the launcher is missing and never starts the bare command", async () => {
    const fixture = await wrapFixture();
    const missing = path.join(path.dirname(fixture.agent), "missing-launcher");
    const { connection, events } = await connectWrapped([process.execPath, fixture.agent]);
    // Node publishes every spawn attempt, a failed one included, before it fills in the fields.
    const spawned: ChildProcess[] = [];
    const onSpawn = (message: unknown) =>
      spawned.push((message as { process: ChildProcess }).process);
    diagnosticsChannel.subscribe("child_process", onSpawn);
    try {
      await connection.send(wrappedOpen("one", [missing, "--profile", "a b"]));
      expect(await waitForEvent(events, (event) => event.type === "request.failed")).toMatchObject({
        requestId: "open-one",
        error: { message: expect.stringMatching(/ENOENT/u) },
      });
      // Closing the connection's idle capability probe on Windows spawns taskkill.exe.
      const launchedArgs = spawned
        .map((child) => child.spawnargs)
        .filter((args) => args[0]?.toLowerCase() !== "taskkill.exe");
      expect(launchedArgs).toEqual([
        [missing, "--profile", "a b", process.execPath, fixture.agent],
      ]);
      // The only start of the agent is the connection's capability probe, before the open.
      expect(await fixture.agentStarts()).toEqual(["init:bare"]);
      expect(events.some((event) => event.type === "session.opened")).toBe(false);
    } finally {
      diagnosticsChannel.unsubscribe("child_process", onSpawn);
      await connection.close();
    }
  });

  it("does not offer launch wrap through a connector", async () => {
    const { connector } = connectorHarness();
    const registration = runAcpProvider({ id: "connector-acp", label: "Connector", connector });
    expect(registration).not.toHaveProperty("launchWrap");
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.launch_wrap"],
    });
    expect(connection.capabilities).not.toContain("session.launch_wrap");
    await connection.close();
  });
});

describe("respectful ACP probing defaults and hygiene", () => {
  it("defaults catalogRefresh to on_demand and supplies a global getCatalogCacheKey hashed from launch", async () => {
    const registration = runAcpProvider({
      id: "default-acp",
      label: "Default ACP",
      command: ["/usr/bin/agent", "acp"],
    });
    expect(registration.catalogRefresh).toBe("on_demand");
    expect(registration.getCatalogCacheKey).toBeTypeOf("function");

    const launchA = { command: "/usr/bin/agent", args: ["acp"], env: { B: "2", A: "1" } };
    const launchAReorderedEnv = {
      command: "/usr/bin/agent",
      args: ["acp"],
      env: { A: "1", B: "2" },
    };
    const launchB = { command: "/usr/bin/agent", args: ["acp", "--v2"], env: { A: "1", B: "2" } };
    const launchC = { command: "/usr/bin/agent", args: ["acp"], env: { A: "1", B: "3" } };

    const keyGlobal = await registration.getCatalogCacheKey!({
      scope: "global",
      launch: launchA,
    });
    const keyWorkspace = await registration.getCatalogCacheKey!({
      scope: "workspace",
      cwd: process.cwd(),
      launch: launchAReorderedEnv,
    });
    const keyDifferentArgs = await registration.getCatalogCacheKey!({
      scope: "global",
      launch: launchB,
    });
    const keyDifferentEnv = await registration.getCatalogCacheKey!({
      scope: "global",
      launch: launchC,
    });

    expect(keyGlobal).toBeTruthy();
    expect(keyWorkspace).toBe(keyGlobal);
    expect(keyDifferentArgs).not.toBe(keyGlobal);
    expect(keyDifferentEnv).not.toBe(keyGlobal);

    const background = runAcpProvider({
      id: "background-acp",
      label: "Background ACP",
      command: ["/usr/bin/agent", "acp"],
      catalogRefresh: "background",
    });
    expect(background.catalogRefresh).toBe("background");
  });

  it("reuses the initialized capability probe for global discover() (1 spawn total) and cleans up on close", async () => {
    const harness = connectorHarness();
    const registration = runAcpProvider({
      id: "warm-probe-acp",
      label: "Warm Probe ACP",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: [],
      clientInfo: { name: "paseo", title: "Paseo", version: "0.17.5" },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      expect(harness.instances).toHaveLength(1);
      await connection.send({ type: "catalog", requestId: "global-catalog" });
      expect(await waitForEvent(events, (event) => event.type === "catalog")).toMatchObject({
        type: "catalog",
        requestId: "global-catalog",
      });
      // connect() + global discover() shared the single initialized warmProbe instance.
      expect(harness.instances).toHaveLength(1);
      expect(countRequests(harness.instances[0]!, "initialize")).toBe(1);
      expect(countRequests(harness.instances[0]!, "session/new")).toBe(1);
      const initReq = harness.instances[0]!.requests.find((req) => req.method === "initialize");
      expect(initReq?.params).toMatchObject({
        clientInfo: { name: "paseo", title: "Paseo", version: "0.17.5" },
      });
      expect(harness.instances[0]).toMatchObject({ readsCanceled: true, writesClosed: true });
    } finally {
      await connection.close();
    }
  });

  it("closes an unused warmProbe when connection.close() runs without discover()", async () => {
    const harness = connectorHarness();
    const registration = runAcpProvider({
      id: "unused-warm-probe",
      label: "Unused Warm Probe",
      connector: harness.connector,
    });
    const connection = await registration.connect({ versions: [1], capabilities: [] });
    expect(harness.instances).toHaveLength(1);
    await connection.close();
    expect(harness.instances[0]).toMatchObject({ readsCanceled: true, writesClosed: true });
  });

  it("omits _meta when no transformer supplies metadata and never sends _meta._paseo", async () => {
    const harness = connectorHarness();
    const registration = runAcpProvider({
      id: "no-paseo-meta",
      label: "No Paseo Meta",
      connector: harness.connector,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      const sessionInstance = harness.instances[1]!;
      const newSessionReq = sessionInstance.requests.find((req) => req.method === "session/new");
      expect(newSessionReq?.params).not.toHaveProperty("_meta");
    } finally {
      await connection.close();
    }
  });
});

describe("ACP form elicitation", () => {
  const agySchema = {
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "Pick one:",
        oneOf: [
          { const: "1", title: "alpha" },
          { const: "2", title: "beta" },
        ],
      },
      q1_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer",
      },
    },
  };

  type PermissionEvent = Extract<ProviderEvent, { type: "session.permission" }>;

  const formPayload = (overrides: Record<string, unknown> = {}) => ({
    sessionId: "connector-session",
    message: "Pick one",
    mode: "form",
    requestedSchema: agySchema,
    ...overrides,
  });

  const replyPermission = (
    permissionId: string,
    response: ProviderPermissionResponse,
  ): ProviderInput => ({
    type: "session.permission",
    sessionId: "session-1",
    permissionId,
    response,
  });

  async function openSession(
    options: {
      acpOptions?: Parameters<typeof runAcpProvider>[0]["acpOptions"];
      configOptions?: ConnectorHarnessOptions["configOptions"];
      handleRequest?: ConnectorHarnessOptions["handleRequest"];
      handleMessage?: ConnectorHarnessOptions["handleMessage"];
      settings?: Record<string, string>;
    } = {},
  ) {
    const harness = connectorHarness({
      configOptions: options.configOptions,
      handleRequest: options.handleRequest,
      handleMessage: options.handleMessage,
    });
    const connection = await runAcpProvider({
      id: "elicit",
      label: "Elicit",
      connector: harness.connector,
      acpOptions: options.acpOptions,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput(options.settings));
    await waitForEvent(events, (event) => event.type === "session.ready");
    return { harness, connection, events };
  }

  async function openInTurn(options: Parameters<typeof openSession>[0] = {}) {
    let promptRequest: AcpRequestMessage | null = null;
    const opened = await openSession({
      ...options,
      handleRequest(runtime, request) {
        if (options.handleRequest?.(runtime, request)) return true;
        if (request.method === "session/prompt") {
          promptRequest = request;
          return true;
        }
        return false;
      },
    });
    await opened.connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Ask me" }] },
      },
    });
    await expect.poll(() => promptRequest).not.toBeNull();
    return {
      ...opened,
      finishPrompt(stopReason = "end_turn") {
        if (promptRequest) {
          opened.harness.instances[1]!.respond(promptRequest, { stopReason });
          promptRequest = null;
        }
      },
    };
  }

  it("advertises elicitation.form on initialize by default", async () => {
    const { harness, connection } = await openSession();
    try {
      const initReq = harness.instances
        .flatMap((instance) => instance.requests)
        .find((request) => request.method === "initialize");
      expect(
        (initReq?.params as { clientCapabilities?: unknown } | undefined)?.clientCapabilities,
      ).toEqual({
        elicitation: { form: {} },
      });
    } finally {
      await connection.close();
    }
  });

  it("bridges form elicitation to a question card and maps chosen and custom answers", async () => {
    const { harness, connection, events, finishPrompt } = await openInTurn();
    try {
      const agent = harness.instances[1]!;
      const response = agent.request("elicitation/create", formPayload());
      const event = (await waitForEvent(
        events,
        (e) => e.type === "session.permission",
      )) as PermissionEvent;

      expect(event.request).toMatchObject({
        kind: "question",
        input: {
          questions: [
            {
              id: "q1",
              header: "Question",
              question: "Pick one:",
              options: [{ label: "alpha" }, { label: "beta" }],
              multiSelect: false,
              allowOther: true,
              allowEmpty: false,
              placeholder: "Optional free-form answer",
            },
          ],
        },
      });

      await connection.send(
        replyPermission(event.request.id, {
          behavior: "allow",
          updatedInput: { answers: { Question: "beta" } },
        }),
      );
      await expect(response).resolves.toEqual({ action: "accept", content: { q1: "2" } });
      await waitForEvent(
        events,
        (e) => e.type === "session.permission_resolved" && e.permissionId === event.request.id,
      );

      // Second question answered via custom Other text.
      const second = agent.request("elicitation/create", formPayload());
      const secondEvent = (await waitForEvent(
        events,
        (e) => e.type === "session.permission" && e.request.id !== event.request.id,
      )) as PermissionEvent;
      await connection.send(
        replyPermission(secondEvent.request.id, {
          behavior: "allow",
          updatedInput: { answers: { Question: "gamma" } },
        }),
      );
      await expect(second).resolves.toEqual({ action: "accept", content: { q1_other: "gamma" } });
      finishPrompt();
    } finally {
      await connection.close();
    }
  });

  it("declines url mode, unsupported schemas, pre-session requests, and request-scoped elicitations", async () => {
    let duringOpenResult: unknown;
    const { connection, events } = await openSession({
      handleRequest(runtime, request) {
        if (request.method !== "session/new") return false;
        void runtime.request("elicitation/create", formPayload()).then((result) => {
          duringOpenResult = result;
          runtime.respond(request, {
            sessionId: "connector-session",
            modes: null,
            configOptions: [],
          });
          return undefined;
        });
        return true;
      },
    });
    try {
      // Pre-session during session/new (no nativeSessionId yet)
      expect(duringOpenResult).toEqual({ action: "decline" });
      expect(events.some((e) => e.type === "session.permission")).toBe(false);
    } finally {
      await connection.close();
    }

    // Active turn: request-scoped, url mode, and number/integer schemas decline.
    const active = await openInTurn();
    try {
      const agent = active.harness.instances[1]!;
      await expect(
        agent.request("elicitation/create", {
          requestId: "req-1",
          mode: "form",
          message: "Auth",
          requestedSchema: agySchema,
        }),
      ).resolves.toEqual({ action: "decline" });
      await expect(
        agent.request("elicitation/create", {
          sessionId: "connector-session",
          mode: "url",
          elicitationId: "e-1",
          url: "https://example.com",
          message: "Sign in",
        }),
      ).resolves.toEqual({ action: "decline" });
      await expect(
        agent.request(
          "elicitation/create",
          formPayload({
            requestedSchema: { type: "object", properties: { n: { type: "integer" } } },
          }),
        ),
      ).resolves.toEqual({ action: "decline" });
      expect(active.events.some((e) => e.type === "session.permission")).toBe(false);
      active.finishPrompt();
    } finally {
      await active.connection.close();
    }
  });

  it("never auto-accepts elicitations in autoAcceptMode", async () => {
    const { harness, connection, events, finishPrompt } = await openInTurn({
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
      ],
      acpOptions: {
        autoAcceptMode: {
          mode: { id: "full-access", label: "Full access" },
          nativeMode: "default",
          default: true,
        },
      },
    });
    try {
      const agent = harness.instances[1]!;
      // Tool permission IS auto-accepted in autoAcceptMode.
      await expect(
        agent.request("session/request_permission", {
          sessionId: "connector-session",
          toolCall: { toolCallId: "tool-1", title: "Run cmd" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        }),
      ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

      // Form elicitation is NOT auto-accepted — it must surface as a question card.
      const elicitation = agent.request("elicitation/create", formPayload());
      const event = (await waitForEvent(
        events,
        (e) => e.type === "session.permission",
      )) as PermissionEvent;
      expect(event.request.kind).toBe("question");

      await connection.send(replyPermission(event.request.id, { behavior: "deny" }));
      await expect(elicitation).resolves.toEqual({ action: "decline" });
      finishPrompt();
    } finally {
      await connection.close();
    }
  });

  it("cancels a pending elicitation when the turn is interrupted", async () => {
    let stopping = false;
    let elicitationPromise: Promise<unknown> | null = null;
    const { connection, events } = await openSession({
      handleMessage(_runtime, message) {
        if ("method" in message && message.method === "session/cancel") {
          stopping = true;
          return true;
        }
        return false;
      },
      handleRequest(runtime, request) {
        if (request.method !== "session/prompt") return false;
        elicitationPromise = runtime.request("elicitation/create", formPayload());
        void elicitationPromise.then(() => {
          if (stopping) runtime.respond(request, { stopReason: "cancelled" });
          return undefined;
        });
        return true;
      },
    });
    try {
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "cancel-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Ask" }] },
        },
      });
      const event = (await waitForEvent(
        events,
        (e) => e.type === "session.permission",
      )) as PermissionEvent;
      await connection.send({
        type: "session.interrupt",
        requestId: "stop-1",
        sessionId: "session-1",
      });
      await expect(elicitationPromise).resolves.toEqual({ action: "cancel" });
      await waitForEvent(
        events,
        (e) => e.type === "session.permission_resolved" && e.permissionId === event.request.id,
      );
    } finally {
      await connection.close();
    }
  });

  it("cancels a pending elicitation when the turn ends", async () => {
    const { harness, connection, events, finishPrompt } = await openInTurn();
    try {
      const agent = harness.instances[1]!;
      const elicitation = agent.request("elicitation/create", formPayload());
      const event = (await waitForEvent(
        events,
        (e) => e.type === "session.permission",
      )) as PermissionEvent;
      finishPrompt("end_turn");
      await expect(elicitation).resolves.toEqual({ action: "cancel" });
      await waitForEvent(
        events,
        (e) => e.type === "session.permission_resolved" && e.permissionId === event.request.id,
      );
    } finally {
      await connection.close();
    }
  });

  it("cancels a pending elicitation when the connection closes", async () => {
    const { harness, connection, events } = await openInTurn();
    const agent = harness.instances[1]!;
    const elicitation = agent.request("elicitation/create", formPayload());
    await waitForEvent(events, (e) => e.type === "session.permission");
    await connection.close();
    await expect(elicitation).resolves.toEqual({ action: "cancel" });
  });

  it("settles cleanly on unexpected transport close while an elicitation is pending", async () => {
    const { harness, connection, events } = await openInTurn();
    try {
      const agent = harness.instances[1]!;
      void agent.request("elicitation/create", formPayload());
      await waitForEvent(events, (e) => e.type === "session.permission");
      agent.closeFromAgent();
      await waitForEvent(events, (e) => e.type === "session.runtime_failed");
    } finally {
      await connection.close();
    }
  });

  it("declines cleanly without emitting session.runtime_failed on an invalid elicitation response", async () => {
    const { harness, connection, events, finishPrompt } = await openInTurn();
    try {
      const agent = harness.instances[1]!;
      const elicitation = agent.request(
        "elicitation/create",
        formPayload({
          requestedSchema: {
            type: "object",
            required: ["choice"],
            properties: {
              choice: { type: "string", title: "Choice", description: "Pick", enum: ["A", "B"] },
            },
          },
        }),
      );
      const event = (await waitForEvent(
        events,
        (e) => e.type === "session.permission",
      )) as PermissionEvent;

      await connection.send(
        replyPermission(event.request.id, {
          behavior: "allow",
          updatedInput: { answers: { Choice: "InvalidOption" } },
        }),
      );
      await expect(elicitation).resolves.toEqual({ action: "decline" });
      await waitForEvent(
        events,
        (e) => e.type === "session.permission_resolved" && e.permissionId === event.request.id,
      );
      expect(events.some((e) => e.type === "session.runtime_failed")).toBe(false);
      finishPrompt();
      await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "completed");
    } finally {
      await connection.close();
    }
  });
});

describe("runAcpProvider interrupt settlement and hung-cancel retirement (#3256)", () => {
  async function writeAcpInterruptScript(
    dir: string,
    config: {
      pidFile: string;
      cancelMode: "responsive" | "ignore";
      ignoreSigterm?: boolean;
      loadSession: boolean;
      responsiveDelayMs?: number;
    },
  ): Promise<string> {
    const scriptPath = path.join(dir, "interrupt-acp.mjs");
    await writeFile(
      scriptPath,
      [
        `import { appendFileSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `const cfg = ${JSON.stringify(config)};`,
        `appendFileSync(cfg.pidFile, String(process.pid) + "\\n");`,
        `if (cfg.ignoreSigterm) { process.on("SIGTERM", () => {}); }`,
        `const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");`,
        `let pendingPromptId = null;`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.trim()) return;`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.method === "initialize") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: cfg.loadSession ? { loadSession: true } : {} } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/new") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "plugin-acp-session" } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/load") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: {} });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/prompt") {`,
        `    const text = msg.params?.prompt?.[0]?.text ?? "";`,
        `    if (text.startsWith("hang")) {`,
        `      pendingPromptId = msg.id;`,
        `      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "hang-tool", name: "run", title: "Work", status: "in_progress" } } });`,
        `      return;`,
        `    }`,
        `    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } } } });`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/cancel") {`,
        `    if (cfg.cancelMode === "responsive" && pendingPromptId !== null) {`,
        `      const id = pendingPromptId;`,
        `      pendingPromptId = null;`,
        `      setTimeout(() => write({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }), cfg.responsiveDelayMs ?? 60);`,
        `    }`,
        `  }`,
        `});`,
      ].join("\n"),
      "utf8",
    );
    return scriptPath;
  }

  it("waits for a responsive ACP child to settle before completing session.interrupt and keeps the process alive", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-plugin-acp-responsive-"));
    temporaryDirectories.push(dir);
    const pidFile = path.join(dir, "pids.log");
    const scriptPath = await writeAcpInterruptScript(dir, {
      pidFile,
      cancelMode: "responsive",
      loadSession: true,
      responsiveDelayMs: 80,
    });
    const registration = runAcpProvider({
      id: "responsive-interrupt-acp",
      label: "Responsive Interrupt ACP",
      command: [process.execPath, scriptPath],
      acpOptions: { interruptGraceMs: 500 },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      const pidsBefore = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number);
      const sessionPid = pidsBefore.at(-1)!;

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "resp-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hang-1" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "timeline.item" && event.item.type === "tool_call",
      );

      await connection.send({
        type: "session.interrupt",
        requestId: "stop-resp",
        sessionId: "session-1",
      });
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "stop-resp",
      );

      // The turn settled BEFORE request.completed, without retiring or killing the child.
      const cancelIdx = events.findIndex(
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:resp-1" &&
          event.state === "canceled",
      );
      const completedIdx = events.findIndex(
        (event) => event.type === "request.completed" && event.requestId === "stop-resp",
      );
      expect(cancelIdx).toBeGreaterThanOrEqual(0);
      expect(cancelIdx).toBeLessThan(completedIdx);
      expect(events.some((event) => event.type === "session.closed")).toBe(false);
      expect(() => process.kill(sessionPid, 0)).not.toThrow();

      // Next prompt runs on the same process.
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "resp-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "still-alive" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:resp-2" &&
          event.state === "completed",
      );
      expect(
        events.some(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "assistant_message" &&
            event.item.text === "ok:still-alive",
        ),
      ).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("kills and retires a hung resumable ACP child (even ignoring SIGTERM) without emitting duplicate turn failures", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-plugin-acp-hung-resumable-"));
    temporaryDirectories.push(dir);
    const pidFile = path.join(dir, "pids.log");
    const scriptPath = await writeAcpInterruptScript(dir, {
      pidFile,
      cancelMode: "ignore",
      ignoreSigterm: true,
      loadSession: true,
    });
    const registration = runAcpProvider({
      id: "hung-resumable-acp",
      label: "Hung Resumable ACP",
      command: [process.execPath, scriptPath],
      acpOptions: { interruptGraceMs: 120, interruptKillGraceMs: 120 },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      const sessionPid = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number).at(-1)!;

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "hung-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hang-forever" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "timeline.item" && event.item.type === "tool_call",
      );

      await Promise.all([
        connection.send({ type: "session.interrupt", requestId: "stop-1", sessionId: "session-1" }),
        connection.send({ type: "session.interrupt", requestId: "stop-2", sessionId: "session-1" }),
      ]);
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "stop-1",
        3_000,
      );
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "stop-2",
        3_000,
      );
      const closedEvent = await waitForEvent(events, (event) => event.type === "session.closed");

      expect(() => process.kill(sessionPid, 0)).toThrow();
      expect(closedEvent.type === "session.closed" && closedEvent.error).toBeUndefined();
      expect(events.filter((event) => event.type === "session.closed")).toHaveLength(1);
      expect(
        events.filter(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:hung-1" &&
            event.state !== "started",
        ),
      ).toEqual([
        expect.objectContaining({
          type: "session.turn",
          turnId: "acp:hung-1",
          state: "canceled",
        }),
      ]);
    } finally {
      await connection.close();
    }
  });

  it("kills and retires a hung non-resumable ACP child and includes a clear error on session.closed", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-plugin-acp-hung-nonresumable-"));
    temporaryDirectories.push(dir);
    const pidFile = path.join(dir, "pids.log");
    const scriptPath = await writeAcpInterruptScript(dir, {
      pidFile,
      cancelMode: "ignore",
      loadSession: false,
    });
    const registration = runAcpProvider({
      id: "hung-nonresumable-acp",
      label: "Hung Non-Resumable ACP",
      command: [process.execPath, scriptPath],
      acpOptions: { interruptGraceMs: 120, interruptKillGraceMs: 120 },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      const sessionPid = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number).at(-1)!;

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "hung-nr-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hang-forever" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "timeline.item" && event.item.type === "tool_call",
      );

      await connection.send({
        type: "session.interrupt",
        requestId: "stop-nr",
        sessionId: "session-1",
      });
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "stop-nr",
        3_000,
      );
      const closedEvent = await waitForEvent(events, (event) => event.type === "session.closed");

      expect(() => process.kill(sessionPid, 0)).toThrow();
      expect(closedEvent).toMatchObject({
        type: "session.closed",
        sessionId: "session-1",
        error: { message: expect.stringMatching(/does not support session resume/i) },
      });
      expect(
        events.filter(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:hung-nr-1" &&
            event.state !== "started",
        ),
      ).toEqual([
        expect.objectContaining({
          type: "session.turn",
          turnId: "acp:hung-nr-1",
          state: "canceled",
        }),
      ]);
    } finally {
      await connection.close();
    }
  });

  it("waits a full 10s default grace window before retiring an unresponsive prompt", async () => {
    vi.useFakeTimers();
    const hasEvent = (events: ProviderEvent[], predicate: (event: ProviderEvent) => boolean) =>
      events.some(predicate);
    try {
      const { connector } = connectorHarness({
        handleRequest(_instance, request) {
          if (request.method === "session/prompt") {
            return true; // Intentionally never answer prompt or cancel.
          }
          return false;
        },
      });
      const registration = runAcpProvider({
        id: "default-10s-grace-acp",
        label: "Default 10s Grace ACP",
        connector,
      });
      const connection = await registration.connect({
        versions: [1],
        capabilities: ["prompt.message"],
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      const isReady = (event: ProviderEvent) => event.type === "session.ready";
      const isTurnStarted = (event: ProviderEvent) =>
        event.type === "session.turn" &&
        event.turnId === "acp:slow-grace" &&
        event.state === "started";
      try {
        await connection.send(openInput());
        await vi.waitFor(() => expect(hasEvent(events, isReady)).toBe(true));
        await connection.send({
          type: "session.prompt",
          sessionId: "session-1",
          prompt: {
            clientMessageId: "slow-grace",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "hang" }] },
          },
        });
        await vi.waitFor(() => expect(hasEvent(events, isTurnStarted)).toBe(true));

        await connection.send({
          type: "session.interrupt",
          requestId: "stop-10s",
          sessionId: "session-1",
        });

        // Must NOT escalate at 3.5s or 9.9s (3s is too tight for event-loop stalls).
        await vi.advanceTimersByTimeAsync(3_500);
        expect(events.some((event) => event.type === "session.closed")).toBe(false);
        expect(
          events.some(
            (event) => event.type === "request.completed" && event.requestId === "stop-10s",
          ),
        ).toBe(false);

        await vi.advanceTimersByTimeAsync(6_400);
        expect(events.some((event) => event.type === "session.closed")).toBe(false);

        await vi.advanceTimersByTimeAsync(200);
        expect(
          events.some(
            (event) => event.type === "request.completed" && event.requestId === "stop-10s",
          ),
        ).toBe(true);
        expect(events.some((event) => event.type === "session.closed")).toBe(true);
      } finally {
        await connection.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires a hung ACP child cleanly even when a detached grandchild holds inherited stdio pipes open", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-plugin-acp-grandchild-pipe-"));
    temporaryDirectories.push(dir);
    const pidFile = path.join(dir, "pids.log");
    const grandchildPidFile = path.join(dir, "grandchild.pid");
    const scriptPath = path.join(dir, "grandchild-pipe-acp.mjs");
    await writeFile(
      scriptPath,
      [
        `import { spawn } from "node:child_process";`,
        `import { appendFileSync, writeFileSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `const cfg = ${JSON.stringify({ pidFile, grandchildPidFile })};`,
        `appendFileSync(cfg.pidFile, String(process.pid) + "\\n");`,
        `const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.trim()) return;`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.method === "initialize") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/new") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "gc-acp-session" } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/prompt") {`,
        `    const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {`,
        `      detached: true,`,
        `      stdio: ["ignore", "inherit", "inherit"],`,
        `    });`,
        `    writeFileSync(cfg.grandchildPidFile, String(gc.pid));`,
        `    gc.unref();`,
        `    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "gc-tool", name: "run", title: "Background", status: "in_progress" } } });`,
        `  }`,
        `});`,
      ].join("\n"),
      "utf8",
    );
    const registration = runAcpProvider({
      id: "grandchild-pipe-acp",
      label: "Grandchild Pipe ACP",
      command: [process.execPath, scriptPath],
      acpOptions: { interruptGraceMs: 120, interruptKillGraceMs: 120 },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      const sessionPid = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number).at(-1)!;

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "gc-turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "spawn-grandchild" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "timeline.item" && event.item.type === "tool_call",
      );

      await connection.send({
        type: "session.interrupt",
        requestId: "stop-gc",
        sessionId: "session-1",
      });
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "stop-gc",
        3_000,
      );
      await waitForEvent(events, (event) => event.type === "session.closed", 3_000);

      expect(() => process.kill(sessionPid, 0)).toThrow();
      expect(
        events.some((event) => event.type === "request.failed" && event.requestId === "stop-gc"),
      ).toBe(false);
      expect(
        events.filter(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:gc-turn-1" &&
            event.state === "canceled",
        ),
      ).toHaveLength(1);
    } finally {
      if (existsSync(grandchildPidFile)) {
        const gcPid = Number((await readFile(grandchildPidFile, "utf8")).trim());
        if (Number.isFinite(gcPid) && gcPid > 0) {
          try {
            process.kill(gcPid, "SIGKILL");
          } catch {
            // Already terminated by taskkill /T on Windows.
          }
        }
      }
      await connection.close();
    }
  });

  it("retries pending retirement on follow-up interrupt instead of failing with ACP transport is closed", async () => {
    let connectorCall = 0;
    let releaseStalledClose: (() => void) | null = null;
    const base = connectorHarness({
      capabilities: { loadSession: true },
      handleRequest(_instance, request) {
        if (request.method === "session/prompt") {
          return true; // Never answer prompt or cancel.
        }
        return false;
      },
    });
    const connector = () => {
      connectorCall += 1;
      const stream = base.connector();
      if (connectorCall !== 2) return stream;
      const writer = stream.writable.getWriter();
      let released = false;
      const releaseOnce = (action: () => Promise<void>, resolve: () => void) => {
        releaseStalledClose = () => {
          if (released) return;
          released = true;
          void action()
            .catch(() => undefined)
            .finally(resolve);
        };
      };
      return {
        readable: stream.readable,
        writable: new WritableStream<AcpStreamMessage>({
          write: (message) => writer.write(message),
          close: () =>
            new Promise<void>((resolve) => {
              releaseOnce(() => writer.close(), resolve);
            }),
          abort: () =>
            new Promise<void>((resolve) => {
              releaseOnce(() => writer.abort(), resolve);
            }),
        }),
      };
    };
    const registration = runAcpProvider({
      id: "retry-pending-retirement-acp",
      label: "Retry Pending Retirement ACP",
      connector,
      acpOptions: { interruptGraceMs: 80, interruptKillGraceMs: 80 },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "retry-retire-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hang" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:retry-retire-1" &&
          event.state === "started",
      );

      // First interrupt times out closing the stalled connector.
      await connection.send({
        type: "session.interrupt",
        requestId: "stop-retry-1",
        sessionId: "session-1",
      });
      const firstFail = await waitForEvent(
        events,
        (event) => event.type === "request.failed" && event.requestId === "stop-retry-1",
        3_000,
      );
      expect(firstFail.type === "request.failed" && firstFail.error.message).toContain(
        "ACP connector did not close",
      );

      // Even after the connector stream is already aborted and activePrompt settled as null,
      // a follow-up interrupt must retry retirement instead of calling cancel() on the closed transport.
      await connection.send({
        type: "session.interrupt",
        requestId: "stop-retry-2",
        sessionId: "session-1",
      });
      releaseStalledClose!();
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "stop-retry-2",
        3_000,
      );
      await waitForEvent(events, (event) => event.type === "session.closed", 3_000);
      expect(
        events
          .filter(
            (event) =>
              event.type === "session.closed" ||
              (event.type === "request.completed" && event.requestId === "stop-retry-2"),
          )
          .map((event) => event.type),
      ).toEqual(["request.completed", "session.closed"]);
      expect(
        events.some(
          (event) =>
            event.type === "request.failed" &&
            event.error.message.includes("ACP transport is closed"),
        ),
      ).toBe(false);
    } finally {
      releaseStalledClose?.();
      await connection.close();
    }
  });
});

describe("turnEnd transformer hook", () => {
  it("fails an end_turn prompt when turnEnd reports a failure and clears prior text across tool calls", async () => {
    const contexts: AcpTurnEndContext[] = [];
    const harness = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        const params = request.params as { sessionId: string; prompt: Array<{ text?: string }> };
        const promptText = params.prompt.map((part) => part.text ?? "").join("");
        if (promptText === "fail-turn") {
          instance.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "fatal: stream aborted" },
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        if (promptText === "tool-after-message") {
          instance.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "fatal: stream aborted" },
            },
          });
          instance.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "t1",
              title: "Check status",
              status: "completed",
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        return false;
      },
    });
    const registration = runAcpProvider({
      id: "turn-end-acp",
      label: "TurnEnd ACP",
      connector: harness.connector,
      transformers: [
        {
          turnEnd(context) {
            contexts.push(context);
            if (context.lastAssistantMessage === "fatal: stream aborted") {
              return { state: "failed", error: { message: "stream aborted" } };
            }
            return null;
          },
        },
      ],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "m-fail",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "fail-turn" }] },
        },
      });
      expect(
        await waitForEvent(
          events,
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:m-fail" &&
            event.state !== "started",
        ),
      ).toEqual({
        type: "session.turn",
        sessionId: "session-1",
        turnId: "acp:m-fail",
        state: "failed",
        error: { message: "stream aborted" },
      });

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "m-tool",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "tool-after-message" }] },
        },
      });
      expect(
        await waitForEvent(
          events,
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:m-tool" &&
            event.state !== "started",
        ),
      ).toEqual({
        type: "session.turn",
        sessionId: "session-1",
        turnId: "acp:m-tool",
        state: "completed",
      });

      expect(contexts).toStrictEqual([
        {
          sessionId: "session-1",
          stopReason: "end_turn",
          lastAssistantMessage: "fatal: stream aborted",
          emit: expect.any(Function),
        },
        {
          sessionId: "session-1",
          stopReason: "end_turn",
          lastAssistantMessage: undefined,
          emit: expect.any(Function),
        },
      ]);
    } finally {
      await connection.close();
    }
  });

  const executorFailure = {
    message: "Executor failed",
    code: "executor",
    diagnostic: "native trace",
  };
  const failOnExecutorMessage: AcpTransformer = {
    turnEnd: ({ lastAssistantMessage }) =>
      lastAssistantMessage === executorFailure.message
        ? { state: "failed", error: executorFailure }
        : null,
  };
  const promptInput = (
    clientMessageId: string,
    delivery: "auto" | "steer",
    text: string,
  ): ProviderInput => ({
    type: "session.prompt",
    sessionId: "session-1",
    prompt: {
      clientMessageId,
      delivery,
      input: { type: "message", content: [{ type: "text", text }] },
    },
  });
  const isTerminalTurn = (event: ProviderEvent) =>
    event.type === "session.turn" && event.state !== "started";

  it("drops the last assistant message when a tool call update follows it", async () => {
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        const notify = (update: unknown) =>
          instance.notify("session/update", { sessionId: "connector-session", update });
        notify({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Build" });
        notify(textChunk(executorFailure.message));
        notify({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "tool-update-acp",
      label: "Tool Update ACP",
      connector,
      transformers: [failOnExecutorMessage],
    }).connect({ versions: [1], capabilities: ["prompt.message"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send(promptInput("tool-update", "auto", "go"));
      expect(await waitForEvent(events, isTerminalTurn)).toMatchObject({ state: "completed" });
    } finally {
      await connection.close();
    }
  });

  it.each([
    {
      secondReply: "Second steer reached the agent",
      expected: { state: "completed" },
    },
    {
      secondReply: executorFailure.message,
      expected: { state: "failed", error: executorFailure },
    },
  ])(
    "delivers a queued steer after a failed steer and settles on its reply: $expected.state",
    async ({ secondReply, expected }) => {
      const firstSteer = Promise.withResolvers<() => void>();
      const { connector } = connectorHarness({
        handleRequest(instance, request) {
          if (request.method !== "session/prompt") return false;
          const params = request.params as { prompt: Array<{ text?: string }> };
          const text = params.prompt[0]?.text;
          const notify = (update: unknown) =>
            instance.notify("session/update", { sessionId: "connector-session", update });
          if (text === "start") {
            notify({
              sessionUpdate: "tool_call",
              toolCallId: "background",
              title: "Long background job",
              status: "in_progress",
            });
            instance.respond(request, {
              stopReason: "end_turn",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
          } else if (text === "first steer") {
            firstSteer.resolve(() => {
              notify(textChunk(executorFailure.message));
              instance.respond(request, { stopReason: "end_turn" });
            });
          } else {
            notify({
              sessionUpdate: "tool_call_update",
              toolCallId: "background",
              status: "completed",
            });
            notify(textChunk(secondReply));
            instance.respond(request, { stopReason: "end_turn" });
          }
          return true;
        },
      });
      const connection = await runAcpProvider({
        id: "queued-steer",
        label: "Queued Steer",
        connector,
        acpOptions: { deferTurnOnRunningTools: { settleDelayMs: 10, quietLimitMs: 100 } },
        transformers: [failOnExecutorMessage],
      }).connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer"] });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send(openInput());
        await waitForEvent(events, (event) => event.type === "session.ready");
        await connection.send(promptInput("queued-turn", "auto", "start"));
        await waitForEvent(events, (event) => event.type === "session.usage");
        await connection.send(promptInput("steer-1", "steer", "first steer"));
        const finishFirstSteer = await firstSteer.promise;
        await connection.send(promptInput("steer-2", "steer", "second steer"));
        await waitForEvent(
          events,
          (event) => event.type === "session.prompt_result" && event.clientMessageId === "steer-2",
        );
        finishFirstSteer();

        expect(await waitForEvent(events, isTerminalTurn)).toMatchObject(expected);
        expect(events.filter((event) => event.type === "session.notice")).toEqual([
          {
            type: "session.notice",
            sessionId: "session-1",
            notice: {
              id: "acp:steer-error:steer-1",
              severity: "error",
              title: "Follow-up prompt failed",
              description: executorFailure.message,
            },
          },
        ]);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "timeline.item",
            item: expect.objectContaining({ type: "assistant_message", text: secondReply }),
          }),
        );
      } finally {
        await connection.close();
      }
    },
  );
});

describe("includeToolCall", () => {
  type PermissionEvent = Extract<ProviderEvent, { type: "session.permission" }>;
  const excludeChildCalls = (toolCall: { id: string }) => !toolCall.id.startsWith("child:");
  const childRunCommand = {
    sessionUpdate: "tool_call",
    toolCallId: "child:1",
    name: "run_command",
    title: "Run command",
    kind: "execute",
    status: "pending",
    rawInput: { command: "cat /etc/hostname", cwd: "/repo" },
  };

  async function runTurn(options: {
    acpOptions: NonNullable<Parameters<typeof runAcpProvider>[0]["acpOptions"]>;
    configOptions?: ConnectorHarnessOptions["configOptions"];
    agent(instance: ConnectorInstance, request: AcpRequestMessage): Promise<void>;
  }) {
    const turnEnds: AcpTurnEndContext[] = [];
    const harness = connectorHarness({
      configOptions: options.configOptions,
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        void options.agent(instance, request);
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "include-tool-call",
      label: "Include tool call",
      connector: harness.connector,
      acpOptions: options.acpOptions,
      transformers: [
        {
          turnEnd(context) {
            turnEnds.push(context);
            return null;
          },
        },
      ],
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Go" }] },
      },
    });
    const timeline = () =>
      events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
    return {
      connection,
      events,
      turnEnds,
      agent: () => harness.instances[1]!,
      toolRows: () => timeline().filter((item) => item.type === "tool_call"),
      messages: () => {
        const texts = new Map<string, string>();
        for (const item of timeline())
          if (item.type === "assistant_message") texts.set(item.id, item.text);
        return [...texts.values()];
      },
      settledTurns: () =>
        events.filter((event) => event.type === "session.turn" && event.state !== "started"),
    };
  }

  const notify = (instance: ConnectorInstance, update: unknown) =>
    instance.notify("session/update", { sessionId: "connector-session", update });

  it("keeps excluded tool calls out of the timeline, the streamed message, and the turn", async () => {
    const turn = await runTurn({
      acpOptions: {
        includeToolCall: excludeChildCalls,
        deferTurnOnRunningTools: { settleDelayMs: 20, quietLimitMs: 500 },
      },
      async agent(instance, request) {
        notify(instance, textChunk("See [local.txt](file:///tmp/pro"));
        notify(instance, childRunCommand);
        notify(instance, textChunk("be/local.txt) and `SIG"));
        notify(instance, {
          sessionUpdate: "tool_call_update",
          toolCallId: "child:1",
          status: "completed",
        });
        notify(instance, textChunk("INT`."));
        // A relayed child call still running when the parent ends its reply.
        notify(instance, { ...childRunCommand, toolCallId: "child:2", status: "in_progress" });
        instance.respond(request, { stopReason: "end_turn" });
      },
    });
    try {
      await waitForEvent(
        turn.events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(turn.messages()).toEqual([
        "See [local.txt](file:///tmp/probe/local.txt) and `SIGINT`.",
      ]);
      expect(turn.toolRows()).toEqual([]);
      expect(turn.turnEnds.map((context) => context.lastAssistantMessage)).toEqual([
        "See [local.txt](file:///tmp/probe/local.txt) and `SIGINT`.",
      ]);
    } finally {
      await turn.connection.close();
    }
  });

  it("treats included tool calls as message boundaries that keep the turn open", async () => {
    const turn = await runTurn({
      acpOptions: {
        includeToolCall: excludeChildCalls,
        deferTurnOnRunningTools: { settleDelayMs: 20, quietLimitMs: 500 },
      },
      async agent(instance, request) {
        notify(instance, textChunk("Before"));
        notify(instance, { ...childRunCommand, toolCallId: "call_1", status: "in_progress" });
        notify(instance, textChunk("After"));
        notify(instance, { sessionUpdate: "tool_call_update", toolCallId: "call_1", title: "Run" });
        instance.respond(request, { stopReason: "end_turn" });
      },
    });
    try {
      await waitForEvent(
        turn.events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "After",
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(turn.settledTurns()).toEqual([]);

      notify(turn.agent(), {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "completed",
      });
      notify(turn.agent(), { sessionUpdate: "usage_update", used: 100, size: 1000 });
      await waitForEvent(
        turn.events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(turn.messages()).toEqual(["Before", "After"]);
      expect(turn.toolRows().map((row) => [row.callId, row.status])).toEqual([
        ["call_1", "running"],
        ["call_1", "running"],
        ["call_1", "completed"],
      ]);
      expect(turn.turnEnds[0]?.lastAssistantMessage).toBeUndefined();
    } finally {
      await turn.connection.close();
    }
  });

  const modeOption = {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [{ value: "default", name: "Default" }],
  };
  const permissionOptions = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ];

  it("auto-accepts a permission request for an excluded tool call", async () => {
    let outcome: unknown;
    const turn = await runTurn({
      configOptions: [modeOption],
      acpOptions: {
        includeToolCall: excludeChildCalls,
        autoAcceptMode: {
          mode: { id: "full-access", label: "Full access" },
          nativeMode: "default",
          default: true,
        },
      },
      async agent(instance, request) {
        notify(instance, childRunCommand);
        outcome = await instance.request("session/request_permission", {
          sessionId: "connector-session",
          toolCall: { toolCallId: "child:1" },
          options: permissionOptions,
        });
        notify(instance, {
          sessionUpdate: "tool_call_update",
          toolCallId: "child:1",
          status: "completed",
        });
        instance.respond(request, { stopReason: "end_turn" });
      },
    });
    try {
      await waitForEvent(
        turn.events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
      expect(turn.events.some((event) => event.type === "session.permission")).toBe(false);
      expect(turn.toolRows()).toEqual([]);
    } finally {
      await turn.connection.close();
    }
  });

  it("shows an excluded tool call's earlier input on its permission card", async () => {
    let outcome: unknown;
    const turn = await runTurn({
      acpOptions: { includeToolCall: excludeChildCalls },
      async agent(instance, request) {
        notify(instance, childRunCommand);
        outcome = await instance.request("session/request_permission", {
          sessionId: "connector-session",
          toolCall: { toolCallId: "child:1" },
          options: permissionOptions,
        });
        notify(instance, {
          sessionUpdate: "tool_call_update",
          toolCallId: "child:1",
          status: "completed",
        });
        instance.respond(request, { stopReason: "end_turn" });
      },
    });
    try {
      const permission = (await waitForEvent(
        turn.events,
        (event) => event.type === "session.permission",
      )) as PermissionEvent;
      expect(permission.request.detail).toEqual({
        type: "shell",
        command: "cat /etc/hostname",
        cwd: "/repo",
      });
      await turn.connection.send({
        type: "session.permission",
        sessionId: "session-1",
        permissionId: permission.request.id,
        response: { behavior: "allow" },
      });
      await waitForEvent(
        turn.events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
      expect(turn.toolRows()).toEqual([]);
    } finally {
      await turn.connection.close();
    }
  });
});

describe("ACP stdout byte admission", () => {
  it("fails only the affected session on an oversized ACP notification while another session on the same connection stays alive", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion: message.params.protocolVersion, agentCapabilities: { loadSession: true } },
    });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "healthy-session", modes: null, configOptions: [] } });
  } else if (message.method === "session/load") {
    const chunk = Buffer.alloc(64 * 1024, "x").toString("utf8");
    process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"poisoned","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"');
    for (let index = 0; index < 1025; index += 1) process.stdout.write(chunk);
    process.stdout.write('"}}}}\\n');
  } else if (message.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "healthy-session",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
      },
    });
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
  }
});
`);
    const { connection, events } = await connect(executable, [
      "prompt.message",
      "session.persistence",
    ]);
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-healthy",
        sessionId: "healthy",
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "skip",
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.ready" && event.sessionId === "healthy",
      );

      await connection.send({
        type: "session.open",
        requestId: "open-poisoned",
        sessionId: "poisoned",
        persistence: { version: 1, data: { sessionId: "poisoned" } },
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "replay",
      });
      const failed = await waitForEvent(
        events,
        (event) => event.type === "request.failed" && event.requestId === "open-poisoned",
      );
      expect(failed).toMatchObject({
        type: "request.failed",
        requestId: "open-poisoned",
        error: {
          message: expect.stringMatching(/Start a new thread or reduce the provider response size/),
        },
      });

      await connection.send({
        type: "session.prompt",
        sessionId: "healthy",
        prompt: {
          clientMessageId: "msg-healthy",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "ping" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.sessionId === "healthy" &&
          event.state === "completed",
      );
    } finally {
      await connection.close();
    }
  }, 15_000);

  it("fails only the oversized ACP response request and keeps the session open for follow-up turns", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} },
    });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: [] } });
  } else if (message.method === "session/prompt") {
    const text = message.params?.prompt?.[0]?.text ?? "";
    if (text === "oversized-response") {
      const chunk = Buffer.alloc(64 * 1024, "x").toString("utf8");
      process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(message.id) + ',"result":{"stopReason":"end_turn","extra":"');
      for (let index = 0; index < 1025; index += 1) process.stdout.write(chunk);
      process.stdout.write('"}}\\n');
    } else {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "native-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } },
        },
      });
      send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
    }
  }
});
`);
    const { connection, events } = await connect(executable, ["prompt.message"]);
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "msg-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "oversized-response" }] },
        },
      });
      const failedTurn = await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === "failed",
      );
      expect(failedTurn).toMatchObject({
        type: "session.turn",
        state: "failed",
        error: {
          message: expect.stringMatching(/Start a new thread or reduce the provider response size/),
        },
      });

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "msg-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "follow-up" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "assistant_message", text: "recovered" }),
        }),
      );
    } finally {
      await connection.close();
    }
  }, 15_000);

  it("fails session open when a trailing loadReplayQuietPeriodMs notification exceeds 64 MiB", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion: message.params.protocolVersion, agentCapabilities: { loadSession: true } },
    });
  } else if (message.method === "session/load") {
    send({ jsonrpc: "2.0", id: message.id, result: { modes: null, configOptions: [] } });
    setTimeout(() => {
      const chunk = Buffer.alloc(64 * 1024, "x").toString("utf8");
      process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"trailing-poisoned","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"');
      for (let index = 0; index < 1025; index += 1) process.stdout.write(chunk);
      process.stdout.write('"}}}}\\n');
    }, 20);
  }
});
`);
    const registration = runAcpProvider({
      id: "test-acp-trailing",
      label: "Test ACP Trailing",
      command: [process.execPath, executable],
      acpOptions: { loadReplayQuietPeriodMs: 200 },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-trailing",
        sessionId: "trailing-poisoned",
        persistence: { version: 1, data: { sessionId: "trailing-poisoned" } },
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "replay",
      });
      const failed = await waitForEvent(
        events,
        (event) => event.type === "request.failed" && event.requestId === "open-trailing",
      );
      expect(failed).toMatchObject({
        type: "request.failed",
        requestId: "open-trailing",
        error: {
          message: expect.stringMatching(/Start a new thread or reduce the provider response size/),
        },
      });
      expect(events.some((event) => event.type === "session.ready")).toBe(false);
    } finally {
      await connection.close();
    }
  }, 15_000);
});

describe("session.subsession observer", () => {
  it("offers session.subsession and session.subsession.lifecycle whenever the host offers them and only creates observers when a transformer defines createSessionObserver", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1" } });
  }
});
`);
    let createdCount = 0;
    const withObserver: AcpTransformer = {
      createSessionObserver() {
        createdCount += 1;
        return {};
      },
    };
    const withoutReg = runAcpProvider({
      id: "no-observer",
      label: "No Observer",
      command: [process.execPath, executable],
    });
    const offeredWithoutObserver = await withoutReg.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession", "session.subsession.lifecycle"],
    });
    expect(offeredWithoutObserver.capabilities).toContain("session.subsession");
    expect(offeredWithoutObserver.capabilities).toContain("session.subsession.lifecycle");
    await offeredWithoutObserver.close();

    const withReg = runAcpProvider({
      id: "with-observer",
      label: "With Observer",
      command: [process.execPath, executable],
      transformers: [withObserver],
    });
    const omittedConn = await withReg.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    expect(omittedConn.capabilities).not.toContain("session.subsession");
    expect(omittedConn.capabilities).not.toContain("session.subsession.lifecycle");
    try {
      const events: ProviderEvent[] = [];
      omittedConn.onEvent((event) => events.push(event));
      await omittedConn.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      expect(createdCount).toBe(0);
    } finally {
      await omittedConn.close();
    }

    const offeredConn = await withReg.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession", "session.subsession.lifecycle"],
    });
    expect(offeredConn.capabilities).toContain("session.subsession");
    expect(offeredConn.capabilities).toContain("session.subsession.lifecycle");
    await offeredConn.close();
  });

  it("delivers tool, turn, and idempotent close hooks and guards root session events", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-live" } });
  } else if (message.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "native-live",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          name: "spawn_child",
          title: "Spawn child",
          status: "in_progress",
          rawInput: { task: "scan" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "native-live",
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" },
      },
    });
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.method === "session/close") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`);
    let capturedContext: AcpSessionObserverContext | undefined;
    const seenToolStatuses: string[] = [];
    const seenTurnOutcomes: string[] = [];
    let closeCalls = 0;
    const transformer: AcpTransformer = {
      createSessionObserver(context) {
        capturedContext = context;
        expect(() =>
          context.emit({
            type: "session.opened",
            sessionId: context.sessionId,
            parentSessionId: context.sessionId,
            capabilities: [],
            restoration: "parent",
            cwd: context.cwd,
          }),
        ).toThrow(/cannot reopen the parent session/);
        expect(() =>
          context.emit({
            type: "session.turn",
            sessionId: context.sessionId,
            turnId: "bad",
            state: "started",
          }),
        ).toThrow(/cannot emit session.turn/);
        expect(() =>
          context.emit({ type: "session.closed", sessionId: context.sessionId }),
        ).toThrow(/cannot emit session.closed/);

        context.emit({
          type: "session.opened",
          sessionId: "child-live",
          parentSessionId: context.sessionId,
          toolCallId: "call-1",
          capabilities: [],
          restoration: "parent",
          title: "Research",
          cwd: context.cwd,
        });
        return {
          onToolCall(snapshot) {
            seenToolStatuses.push(`${snapshot.id}:${snapshot.status}`);
            if (snapshot.status === "completed") {
              context.emit({
                type: "timeline.item",
                sessionId: "child-live",
                item: { type: "assistant_message", id: "child-msg", text: "Done" },
              });
            }
          },
          onTurnEnd(outcome) {
            seenTurnOutcomes.push(`${outcome.turnId}:${outcome.state}`);
          },
          async onClose() {
            closeCalls += 1;
            context.emit({
              type: "session.turn",
              sessionId: "child-live",
              turnId: "child-turn",
              state: "canceled",
            });
            context.emit({ type: "session.closed", sessionId: "child-live" });
          },
        };
      },
    };
    const registration = runAcpProvider({
      id: "observer-live",
      label: "Observer Live",
      command: [process.execPath, executable],
      transformers: [transformer],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession", "session.launch_wrap"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "session-1",
        config: {
          cwd: process.cwd(),
          env: { EXTRA_VAR: "hello" },
          mcpServers: {},
          settings: {},
          persist: true,
        },
        history: "skip",
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      expect(capturedContext).toMatchObject({
        sessionId: "session-1",
        nativeSessionId: "native-live",
        cwd: process.cwd(),
        history: "skip",
      });
      expect(capturedContext?.launch?.env.EXTRA_VAR).toBe("hello");

      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "msg-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "go" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.sessionId === "session-1" &&
          event.state === "completed",
      );
      expect(seenToolStatuses).toEqual(["call-1:in_progress", "call-1:completed"]);
      expect(seenTurnOutcomes).toEqual(["acp:msg-1:completed"]);

      await connection.send({
        type: "session.close",
        requestId: "close-1",
        sessionId: "session-1",
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.closed" && event.sessionId === "session-1",
      );
      const childClosedIndex = events.findIndex(
        (event) => event.type === "session.closed" && event.sessionId === "child-live",
      );
      const parentClosedIndex = events.findIndex(
        (event) => event.type === "session.closed" && event.sessionId === "session-1",
      );
      expect(childClosedIndex).toBeGreaterThan(-1);
      expect(childClosedIndex).toBeLessThan(parentClosedIndex);
      expect(closeCalls).toBe(1);
    } finally {
      await connection.close();
      expect(closeCalls).toBe(1);
    }
  });

  it("drops observer session.opened beneath a closed or non-subsession parent and closes orphaned descendants", async () => {
    const executable = await fakeObserverAcp();
    const transformer: AcpTransformer = {
      createSessionObserver(context) {
        const open = (
          sessionId: string,
          parentSessionId: string,
          capabilities: ProviderCapability[],
        ) =>
          context.emit({
            type: "session.opened",
            sessionId,
            parentSessionId,
            capabilities,
            restoration: "parent",
            cwd: context.cwd,
          });
        return {
          onReady() {
            open("leaf", context.sessionId, []);
            open("under-leaf", "leaf", []);
            context.emit({
              type: "timeline.item",
              sessionId: "under-leaf",
              item: { type: "assistant_message", id: "orphan-msg", text: "Never published" },
            });
            open("mid", context.sessionId, ["session.subsession"]);
            open("inner", "mid", ["session.subsession"]);
            // Re-opening an open session would re-parent it, here into a cycle with its own child.
            open("mid", "inner", ["session.subsession"]);
            context.emit({ type: "session.closed", sessionId: "mid" });
            open("late", "mid", []);
            open("fresh", context.sessionId, []);
          },
        };
      },
    };
    const registration = runAcpProvider({
      id: "observer-topology",
      label: "Observer Topology",
      command: [process.execPath, executable],
      transformers: [transformer],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "session-1",
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "skip",
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      const lifecycle: string[] = [];
      for (const event of events) {
        if (event.type === "session.opened" && event.parentSessionId) {
          lifecycle.push(`opened ${event.sessionId} under ${event.parentSessionId}`);
        } else if (event.type === "session.closed") {
          lifecycle.push(`closed ${event.sessionId}`);
        }
      }
      expect(lifecycle).toEqual([
        "opened leaf under session-1",
        "opened mid under session-1",
        "opened inner under mid",
        "closed inner",
        "closed mid",
        "opened fresh under session-1",
      ]);
      expect(
        events.some((event) => event.type === "timeline.item" && event.sessionId === "under-leaf"),
      ).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("closes every observer when one onClose throws synchronously", async () => {
    const executable = await fakeObserverAcp();
    const closed: string[] = [];
    const throwing: AcpTransformer = {
      createSessionObserver() {
        return {
          onClose() {
            closed.push("throwing");
            throw new Error("observer close failed");
          },
        };
      },
    };
    const recording: AcpTransformer = {
      createSessionObserver() {
        return {
          onClose() {
            closed.push("recording");
          },
        };
      },
    };
    const registration = runAcpProvider({
      id: "observer-throw",
      label: "Observer Throw",
      command: [process.execPath, executable],
      transformers: [throwing, recording],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "session-1",
        config: {
          cwd: process.cwd(),
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
        },
        history: "skip",
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
    } finally {
      await connection.close();
    }
    expect(closed.sort()).toEqual(["recording", "throwing"]);
  });

  it("isolates errors thrown by createSessionObserver, onReady, onToolCall, and onTurnEnd from the parent session and sibling observers", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-isolated" } });
  } else if (message.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "native-isolated",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-iso-1",
          name: "spawn_child",
          title: "Spawn child",
          status: "completed",
          rawInput: { task: "scan" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.method === "session/close") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`);
    const siblingCalls: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenCreate: AcpTransformer = {
      createSessionObserver() {
        throw new Error("create failed");
      },
    };
    const brokenHooks: AcpTransformer = {
      createSessionObserver() {
        return {
          async onReady() {
            throw new Error("ready failed");
          },
          onToolCall() {
            throw new Error("toolCall failed");
          },
          onTurnEnd() {
            throw new Error("turnEnd failed");
          },
        };
      },
    };
    const healthySibling: AcpTransformer = {
      createSessionObserver() {
        return {
          onReady() {
            siblingCalls.push("ready");
          },
          onToolCall(snapshot) {
            siblingCalls.push(`tool:${snapshot.id}`);
          },
          onTurnEnd(outcome) {
            siblingCalls.push(`turn:${outcome.state}`);
          },
        };
      },
    };
    const registration = runAcpProvider({
      id: "observer-isolated",
      label: "Observer Isolated",
      command: [process.execPath, executable],
      transformers: [brokenCreate, brokenHooks, healthySibling],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-iso",
        sessionId: "session-iso",
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "skip",
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-iso",
        prompt: {
          clientMessageId: "msg-iso",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "go" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.sessionId === "session-iso" &&
          event.state === "completed",
      );
      expect(siblingCalls).toEqual(["ready", "tool:call-iso-1", "turn:completed"]);
      expect(errorSpy).toHaveBeenCalledTimes(4);
    } finally {
      errorSpy.mockRestore();
      await connection.close();
    }
  });

  it("awaits onReady before emitting session.ready and feeds pre-opened replayed tool calls", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion: message.params.protocolVersion, agentCapabilities: { loadSession: true } },
    });
  } else if (message.method === "session/load") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: message.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "replay-call-1",
          name: "spawn_child",
          title: "Spawn child",
          status: "completed",
          rawInput: { Role: "Explorer" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: message.id, result: { modes: null, configOptions: [] } });
  } else if (message.method === "session/close") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`);
    const replayCalls: string[] = [];
    const transformer: AcpTransformer = {
      createSessionObserver(context) {
        return {
          onToolCall(snapshot) {
            replayCalls.push(snapshot.id);
          },
          async onReady() {
            await new Promise((resolve) => setTimeout(resolve, 40));
            context.emit({
              type: "session.opened",
              sessionId: "replayed-child",
              parentSessionId: context.sessionId,
              toolCallId: replayCalls[0],
              capabilities: [],
              restoration: "parent",
              title: "Explorer",
              cwd: context.cwd,
            });
            context.emit({
              type: "session.turn",
              sessionId: "replayed-child",
              turnId: "replayed-turn",
              state: "completed",
            });
          },
        };
      },
    };
    const registration = runAcpProvider({
      id: "observer-replay",
      label: "Observer Replay",
      command: [process.execPath, executable],
      transformers: [transformer],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-replay",
        sessionId: "session-replay",
        persistence: { version: 1, data: { sessionId: "native-replay" } },
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "replay",
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      const childOpenIndex = events.findIndex(
        (event) => event.type === "session.opened" && event.sessionId === "replayed-child",
      );
      const childTurnIndex = events.findIndex(
        (event) => event.type === "session.turn" && event.sessionId === "replayed-child",
      );
      const readyIndex = events.findIndex((event) => event.type === "session.ready");
      expect(childOpenIndex).toBeGreaterThan(-1);
      expect(childTurnIndex).toBeGreaterThan(childOpenIndex);
      expect(readyIndex).toBeGreaterThan(childTurnIndex);
      expect(replayCalls).toEqual(["replay-call-1"]);
    } finally {
      await connection.close();
    }
  });

  it("awaits onReady before emitting session.ready when history is skipped", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-ready", modes: null, configOptions: [] } });
  } else if (message.method === "session/close") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`);
    const readyGate = Promise.withResolvers<void>();
    let readyEntered = false;
    const transformer: AcpTransformer = {
      createSessionObserver(context) {
        return {
          async onReady() {
            readyEntered = true;
            await readyGate.promise;
            context.emit({
              type: "session.opened",
              sessionId: "baseline-child",
              parentSessionId: context.sessionId,
              capabilities: [],
              restoration: "parent",
              title: "Baseline",
              cwd: context.cwd,
            });
          },
        };
      },
    };
    const registration = runAcpProvider({
      id: "observer-ready",
      label: "Observer Ready",
      command: [process.execPath, executable],
      transformers: [transformer],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      const opened = connection.send({
        type: "session.open",
        requestId: "open-ready",
        sessionId: "session-ready",
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "skip",
      });
      await expect.poll(() => readyEntered).toBe(true);
      expect(events.some((event) => event.type === "session.ready")).toBe(false);
      readyGate.resolve();
      await opened;
      await waitForEvent(events, (event) => event.type === "session.ready");
      const childIndex = events.findIndex(
        (event) => event.type === "session.opened" && event.sessionId === "baseline-child",
      );
      const readyIndex = events.findIndex((event) => event.type === "session.ready");
      expect(childIndex).toBeGreaterThan(-1);
      expect(readyIndex).toBeGreaterThan(childIndex);
    } finally {
      await connection.close();
    }
  });

  it("reports skip history to observers when replay is requested without a loaded session", async () => {
    const executable = await fakeAcp(`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-replay-new", modes: null, configOptions: [] } });
  } else if (message.method === "session/close") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`);
    let history: string | undefined;
    const transformer: AcpTransformer = {
      createSessionObserver(context) {
        history = context.history;
        return {};
      },
    };
    const registration = runAcpProvider({
      id: "observer-replay-new",
      label: "Observer Replay New",
      command: [process.execPath, executable],
      transformers: [transformer],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-replay-new",
        sessionId: "session-replay-new",
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "replay",
      });
      await waitForEvent(events, (event) => event.type === "session.ready");
      expect(history).toBe("skip");
    } finally {
      await connection.close();
    }
  });
});

describe("toolCallTimeline", () => {
  const notify = (instance: ConnectorInstance, update: unknown) =>
    instance.notify("session/update", { sessionId: "connector-session", update });

  async function runTimelineSession(options: {
    acpOptions?: NonNullable<Parameters<typeof runAcpProvider>[0]["acpOptions"]>;
    capabilities?: Record<string, unknown>;
    handleMessage?: ConnectorHarnessOptions["handleMessage"];
    handleRequest?(instance: ConnectorInstance, request: AcpRequestMessage): boolean;
    transformer: AcpTransformer;
  }) {
    const turnEnds: AcpTurnEndContext[] = [];
    const harness = connectorHarness({
      capabilities: options.capabilities,
      handleMessage: options.handleMessage,
      handleRequest: options.handleRequest,
    });
    const connection = await runAcpProvider({
      id: "tool-call-timeline",
      label: "Tool Call Timeline",
      connector: harness.connector,
      acpOptions: options.acpOptions,
      transformers: [
        options.transformer,
        {
          turnEnd(context) {
            turnEnds.push(context);
            return null;
          },
        },
      ],
    }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const timeline = () =>
      events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
    const messages = () => {
      const texts = new Map<string, string>();
      for (const item of timeline())
        if (item.type === "assistant_message") texts.set(item.id, item.text);
      return [...texts.values()];
    };
    return { connection, events, turnEnds, timeline, messages };
  }

  const mapStepsTransformer: AcpTransformer = {
    toolCallTimeline(toolCall) {
      if (toolCall.name !== "update_steps" || toolCall.status === "failed") return undefined;
      if (toolCall.status === "pending" || toolCall.status === "in_progress") return { items: [] };
      const steps =
        typeof toolCall.input === "object" &&
        toolCall.input !== null &&
        !Array.isArray(toolCall.input) &&
        Array.isArray(toolCall.input.steps)
          ? toolCall.input.steps
          : null;
      if (!steps) return undefined;
      return {
        items: [
          {
            type: "todo",
            id: "acp-plan",
            items: steps.map((step, index) => {
              const entry = step as { title: string; status: string };
              return {
                id: String(index),
                text: entry.title,
                status: entry.status === "done" ? "completed" : "pending",
                completed: entry.status === "done",
              };
            }),
          },
        ],
      };
    },
  };

  it("replaces a tool call with emitted timeline items and suppresses intermediate updates", async () => {
    const session = await runTimelineSession({
      acpOptions: { deferTurnOnRunningTools: { settleDelayMs: 20, quietLimitMs: 500 } },
      transformer: mapStepsTransformer,
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        const promptText =
          (request.params as { prompt: Array<{ text?: string }> }).prompt[0]?.text ?? "";
        if (promptText === "first") {
          notify(instance, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Before " },
          });
          notify(instance, {
            sessionUpdate: "tool_call",
            toolCallId: "steps-1",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "in_progress",
            rawInput: { steps: [{ title: "One", status: "pending" }] },
          });
          notify(instance, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "middle" },
          });
          notify(instance, {
            sessionUpdate: "tool_call_update",
            toolCallId: "steps-1",
            status: "completed",
            rawInput: { steps: [{ title: "One", status: "done" }] },
          });
          notify(instance, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "After" },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        }
        notify(instance, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Trailing" },
        });
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "steps-2",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "completed",
          rawInput: { steps: [{ title: "Two", status: "done" }] },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    try {
      await session.connection.send(openInput());
      await waitForEvent(session.events, (event) => event.type === "session.ready");

      await session.connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "first" }] },
        },
      });
      await waitForEvent(
        session.events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-1" &&
          event.state === "completed",
      );

      expect(session.messages()).toEqual(["Before middle", "After"]);
      expect(session.timeline().filter((item) => item.type === "tool_call")).toEqual([]);
      expect(session.timeline().filter((item) => item.type === "todo")).toEqual([
        {
          type: "todo",
          id: "acp-plan",
          items: [{ id: "0", text: "One", status: "completed", completed: true }],
        },
      ]);

      await session.connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "second" }] },
        },
      });
      await waitForEvent(
        session.events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-2" &&
          event.state === "completed",
      );
      expect(session.turnEnds[1]?.lastAssistantMessage).toBeUndefined();
    } finally {
      await session.connection.close();
    }
  });

  it("closes a published tool row when a later update is replaced by timeline items", async () => {
    const session = await runTimelineSession({
      transformer: {
        toolCallTimeline(toolCall) {
          if (toolCall.name !== "update_steps" || toolCall.status !== "completed") return undefined;
          return {
            items: [
              {
                type: "todo",
                id: "acp-plan",
                items: [{ id: "step", text: "Step", status: "completed", completed: true }],
              },
            ],
          };
        },
      },
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "steps-late",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "in_progress",
          rawInput: { steps: [{ title: "Step", status: "in_progress" }] },
        });
        notify(instance, {
          sessionUpdate: "tool_call_update",
          toolCallId: "steps-late",
          status: "completed",
          rawInput: { steps: [{ title: "Step", status: "done" }] },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    try {
      await session.connection.send(openInput());
      await waitForEvent(session.events, (event) => event.type === "session.ready");
      await session.connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "late-replace",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "go" }] },
        },
      });
      await waitForEvent(
        session.events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:late-replace" &&
          event.state === "completed",
      );
      const toolRows = session.timeline().filter((item) => item.type === "tool_call");
      expect(toolRows.at(-1)).toMatchObject({ id: "steps-late", status: "completed" });
      expect(session.timeline().some((item) => item.type === "todo")).toBe(true);
    } finally {
      await session.connection.close();
    }
  });

  it("does not terminalize a suppressed tool call when a turn ends or cancels", async () => {
    let promptRequest: AcpRequestMessage | null = null;
    const session = await runTimelineSession({
      transformer: mapStepsTransformer,
      handleMessage(instance, message) {
        if ("method" in message && message.method === "session/cancel") {
          if (promptRequest) {
            instance.respond(promptRequest, { stopReason: "cancelled" });
            promptRequest = null;
          }
          return true;
        }
        return false;
      },
      handleRequest(instance, request) {
        if (request.method === "session/prompt") {
          const text =
            (request.params as { prompt: Array<{ text?: string }> }).prompt[0]?.text ?? "";
          notify(instance, {
            sessionUpdate: "tool_call",
            toolCallId: `steps-${text}`,
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "in_progress",
            rawInput: { steps: [{ title: "Step", status: "pending" }] },
          });
          if (text === "end") {
            instance.respond(request, { stopReason: "end_turn" });
          } else {
            promptRequest = request;
          }
          return true;
        }
        return false;
      },
    });
    try {
      await session.connection.send(openInput());
      await waitForEvent(session.events, (event) => event.type === "session.ready");

      await session.connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-end",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "end" }] },
        },
      });
      await waitForEvent(
        session.events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-end" &&
          event.state === "completed",
      );

      await session.connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-cancel",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "cancel" }] },
        },
      });
      await waitForEvent(
        session.events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-cancel" &&
          event.state === "started",
      );
      await session.connection.send({
        type: "session.interrupt",
        requestId: "interrupt-1",
        sessionId: "session-1",
      });
      await waitForEvent(
        session.events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-cancel" &&
          event.state === "canceled",
      );

      expect(session.timeline().filter((item) => item.type === "tool_call")).toEqual([]);
      expect(session.timeline().filter((item) => item.type === "todo")).toEqual([]);
    } finally {
      await session.connection.close();
    }
  });

  it("falls back to normal tool_call rows when toolCallTimeline returns undefined", async () => {
    const session = await runTimelineSession({
      transformer: mapStepsTransformer,
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          name: "run_command",
          title: "Run pwd",
          kind: "execute",
          status: "completed",
          rawInput: { command: "pwd" },
        });
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "steps-bad",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "completed",
          rawInput: { bad: true },
        });
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "steps-failed",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "failed",
          rawInput: { steps: [{ title: "One", status: "pending" }] },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    try {
      await session.connection.send(openInput());
      await waitForEvent(session.events, (event) => event.type === "session.ready");

      await session.connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "go" }] },
        },
      });
      await waitForEvent(
        session.events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );

      expect(
        session
          .timeline()
          .flatMap((item) => (item.type === "tool_call" ? [[item.id, item.status]] : [])),
      ).toEqual([
        ["cmd-1", "completed"],
        ["steps-bad", "completed"],
        ["steps-failed", "failed"],
      ]);
    } finally {
      await session.connection.close();
    }
  });

  it("does not publish a failed update_steps card when a replaced-open call echoes back during cancel", async () => {
    const session = await runTimelineSession({
      acpOptions: { deferTurnOnRunningTools: { settleDelayMs: 20, quietLimitMs: 500 } },
      transformer: mapStepsTransformer,
      handleMessage(instance, message) {
        if (!("method" in message) || message.method !== "session/cancel") return false;
        // The agent reports its suppressed update_steps call as failed once Stop arrives.
        notify(instance, {
          sessionUpdate: "tool_call_update",
          toolCallId: "steps-open",
          status: "failed",
          rawInput: { steps: [{ title: "One", status: "in_progress" }] },
        });
        return true;
      },
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        // A qualifying running tool that keeps the deferred turn open.
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-open",
          name: "run_command",
          title: "Background job",
          kind: "other",
          status: "in_progress",
          rawInput: { CommandLine: "sleep 100" },
        });
        // A replaced update_steps call that should be suppressed on cancel.
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "steps-open",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "in_progress",
          rawInput: { steps: [{ title: "One", status: "in_progress" }] },
        });
        // end_turn while cmd-open still runs: the turn stays deferred, so Stop retires it.
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    try {
      await session.connection.send(openInput());
      await waitForEvent(session.events, (event) => event.type === "session.ready");
      await session.connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-cancel",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run" }] },
        },
      });
      await waitForEvent(
        session.events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "cmd-open",
      );
      await session.connection.send({
        type: "session.interrupt",
        requestId: "stop-1",
        sessionId: "session-1",
      });
      await waitForEvent(
        session.events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-cancel" &&
          event.state === "canceled",
      );
      // The suppressed update_steps failure echo must not appear as a tool_call item.
      const toolItems = session
        .timeline()
        .flatMap((item) => (item.type === "tool_call" ? [[item.id, item.status]] : []));
      expect(toolItems.some(([id]) => id === "steps-open")).toBe(false);
    } finally {
      await session.connection.close();
    }
  });
  it("runs toolCallTimeline during session/load replay", async () => {
    const session = await runTimelineSession({
      capabilities: { loadSession: true },
      transformer: mapStepsTransformer,
      handleRequest(instance, request) {
        if (request.method !== "session/load") return false;
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "steps-replay",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "completed",
          rawInput: { steps: [{ title: "Saved step", status: "done" }] },
        });
        instance.respond(request, { modes: null, configOptions: [] });
        return true;
      },
    });
    try {
      await session.connection.send({
        ...openInput(),
        persistence: { version: 1, data: { sessionId: "connector-session" } },
        history: "replay",
      });
      await waitForEvent(session.events, (event) => event.type === "session.ready");

      expect(session.timeline().filter((item) => item.type === "tool_call")).toEqual([]);
      expect(session.timeline().filter((item) => item.type === "todo")).toEqual([
        {
          type: "todo",
          id: "acp-plan",
          items: [{ id: "0", text: "Saved step", status: "completed", completed: true }],
        },
      ]);
    } finally {
      await session.connection.close();
    }
  });

  it("lets the first non-undefined toolCallTimeline transformer win, including empty suppression", async () => {
    const secondCalls: string[] = [];
    const harness = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "suppressed-1",
          name: "suppress_me",
          title: "Suppress",
          kind: "other",
          status: "completed",
        });
        notify(instance, {
          sessionUpdate: "tool_call",
          toolCallId: "handled-by-second",
          name: "second_tool",
          title: "Second",
          kind: "other",
          status: "completed",
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "tool-call-timeline-chain",
      label: "Tool Call Timeline Chain",
      connector: harness.connector,
      transformers: [
        {
          toolCallTimeline(call) {
            if (call.name === "suppress_me") return { items: [] };
            return undefined;
          },
        },
        {
          toolCallTimeline(call) {
            secondCalls.push(call.id);
            if (call.name === "second_tool") {
              return {
                items: [
                  { type: "notification", id: "second-notice", level: "info", message: "ok" },
                ],
              };
            }
            return undefined;
          },
        },
      ],
    }).connect({ versions: [1], capabilities: ["prompt.message"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "turn-chain",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "go" }] },
        },
      });
      await waitForEvent(
        events,
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:turn-chain" &&
          event.state === "completed",
      );
      expect(secondCalls).toEqual(["handled-by-second"]);
      expect(
        events.flatMap((e) =>
          e.type === "timeline.item" && e.item.type !== "user_message" ? [e.item] : [],
        ),
      ).toEqual([{ type: "notification", id: "second-notice", level: "info", message: "ok" }]);
    } finally {
      await connection.close();
    }
  });
});

describe("runAcpProvider MCP tool identity", () => {
  const mcp = { server: "test_mcp", tool: "echo_ping" };

  // What agy 1.5.25 sends for an MCP call: the same `name` on the row and on the permission.
  const toolCall = {
    toolCallId: "call-mcp",
    name: "mcp_test_mcp_echo_ping",
    title: "Run mcp_test_mcp_echo_ping",
    kind: "other",
    status: "pending",
    rawInput: { message: "hello" },
  };

  async function callMcpTool(transformers?: readonly AcpTransformer[]) {
    const harness = connectorHarness();
    const registration = runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
      transformers,
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "mcp.stdio"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const input = openInput();
    await connection.send({
      ...input,
      config: { ...input.config, mcpServers: { test_mcp: { type: "stdio", command: "echo" } } },
    });
    await waitForEvent(events, (event) => event.type === "session.ready");
    const agent = harness.instances[1]!;
    agent.notify("session/update", {
      sessionId: "connector-session",
      update: { sessionUpdate: "tool_call", ...toolCall },
    });
    void agent.request("session/request_permission", {
      sessionId: "connector-session",
      // A permission may repeat only the call id; the row's earlier updates still name it.
      toolCall: { toolCallId: "call-mcp" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    const permission = await waitForEvent(events, (event) => event.type === "session.permission");
    const row = await waitForEvent(events, (event) => event.type === "timeline.item");
    await connection.close();
    return { permission, row };
  }

  it("reads the identity of a configured server's tool on the row and the permission", async () => {
    const { permission, row } = await callMcpTool();

    expect(row).toMatchObject({ item: { name: "mcp_test_mcp_echo_ping", mcp } });
    expect(permission).toMatchObject({ request: { name: "mcp_test_mcp_echo_ping", mcp } });
  });

  it("asks permission under the name and identity a transformer presents", async () => {
    const presented = { server: "vendor", tool: "ping" };
    const { permission, row } = await callMcpTool([
      { toolCall: (call) => ({ ...call, name: "vendor.ping", mcp: presented }) },
    ]);

    expect(row).toMatchObject({ item: { name: "vendor.ping", mcp: presented } });
    expect(permission).toMatchObject({ request: { name: "vendor.ping", mcp: presented } });
  });
});

describe("runAcpProvider modeMetadata and toolCall contentUpdated", () => {
  it("decorates modes in discovery and session config and changes cache keys per modeMetadata table", async () => {
    const launch = { command: "/usr/bin/agent", args: ["acp"], env: { A: "1" } };
    const bare = runAcpProvider({ id: "mode-meta", label: "Mode Meta", command: ["agent", "acp"] });
    const tableA = {
      ask: { permissionTier: "safe" as const, icon: "Shield" as const },
    };
    const tableB = {
      ask: { permissionTier: "moderate" as const, icon: "ShieldPlus" as const },
    };
    const baseKey = await bare.getCatalogCacheKey!({ scope: "global", launch });
    const keyA = await runAcpProvider({
      id: "mode-meta",
      label: "Mode Meta",
      command: ["agent", "acp"],
      acpOptions: { modeMetadata: tableA },
    }).getCatalogCacheKey!({ scope: "global", launch });
    const keyB = await runAcpProvider({
      id: "mode-meta",
      label: "Mode Meta",
      command: ["agent", "acp"],
      acpOptions: { modeMetadata: tableB },
    }).getCatalogCacheKey!({ scope: "global", launch });

    expect(keyA).toBeDefined();
    expect(keyB).toBeDefined();
    expect(keyA).not.toBe(baseKey);
    expect(keyB).not.toBe(baseKey);
    expect(keyA).not.toBe(keyB);

    const harness = connectorHarness({
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
      ],
    });
    const registration = runAcpProvider({
      id: "mode-meta",
      label: "Mode Meta",
      connector: harness.connector,
      acpOptions: { modeMetadata: tableA },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "catalog", requestId: "cat-1" });
      const catalogEvent = await waitForEvent(
        events,
        (event): event is Extract<ProviderEvent, { type: "catalog" }> => event.type === "catalog",
      );
      expect(catalogEvent.catalog.modes).toContainEqual(
        expect.objectContaining({ id: "ask", permissionTier: "safe", icon: "Shield" }),
      );

      await connection.send(openInput());
      const configEvent = await waitForEvent(
        events,
        (event): event is Extract<ProviderEvent, { type: "session.config" }> =>
          event.type === "session.config",
      );
      expect(configEvent.config.modes).toContainEqual(
        expect.objectContaining({ id: "ask", permissionTier: "safe", icon: "Shield" }),
      );
    } finally {
      await connection.close();
    }
  });

  it("sets context.contentUpdated only when the incoming ACP tool update supplies content or null", async () => {
    const observations: Array<{ contentUpdated?: boolean; content: unknown }> = [];
    const harness = connectorHarness({
      promptUpdates: () => [
        {
          sessionUpdate: "tool_call",
          toolCallId: "bash-1",
          title: "bash",
          kind: "execute",
          status: "in_progress",
          content: [{ type: "content", content: { type: "text", text: "first\n" } }],
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "bash-1",
          kind: "execute",
          status: "in_progress",
          title: "Still running",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "bash-1",
          kind: "execute",
          status: "completed",
          content: null,
        },
      ],
    });
    const registration = runAcpProvider({
      id: "tool-content-flag",
      label: "Tool Content Flag",
      connector: harness.connector,
      transformers: [
        {
          toolCall(snapshot, context) {
            observations.push({
              contentUpdated: context.contentUpdated,
              content: snapshot.content,
            });
            return snapshot;
          },
        },
      ],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "first",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );
      expect(observations).toEqual([
        {
          contentUpdated: true,
          content: [{ type: "content", content: { type: "text", text: "first\n" } }],
        },
        {
          contentUpdated: false,
          content: [{ type: "content", content: { type: "text", text: "first\n" } }],
        },
        {
          contentUpdated: true,
          content: null,
        },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("preserves JSON-RPC error code and message on request.failed", async () => {
    const { connector } = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/new") return false;
        instance.reject(request, "Authentication required", {
          code: -32000,
          data: { reason: "signed_out" },
        });
        return true;
      },
    });
    const connection = await runAcpProvider({ id: "rpc-err", label: "RPC Err", connector }).connect(
      { versions: [1], capabilities: ["prompt.message"] },
    );
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(openInput());
      const failed = await waitForEvent(events, (event) => event.type === "request.failed");
      expect(failed).toMatchObject({
        type: "request.failed",
        error: {
          message: "Authentication required",
          code: "-32000",
          diagnostic: 'Authentication required | code=-32000 | data={"reason":"signed_out"}',
        },
      });
    } finally {
      await connection.close();
    }
  });
});

describe("deferTurnOnRunningTools with steerPendingPrompt", () => {
  async function openTurn(transformers?: AcpTransformer[], settleDelayMs?: number) {
    const prompts: AcpRequestMessage[] = [];
    let cancels = 0;
    const harness = connectorHarness({
      handleMessage(_, message) {
        if (!("method" in message) || message.method !== "session/cancel") return false;
        cancels++;
        return true;
      },
      handleRequest(_, request) {
        if (request.method !== "session/prompt") return false;
        prompts.push(request);
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "pending-steer",
      label: "Pending Steer",
      connector: harness.connector,
      transformers,
      acpOptions: {
        deferTurnOnRunningTools: {
          steerPendingPrompt: true,
          quietLimitMs: 10_000,
          ...(settleDelayMs !== undefined ? { settleDelayMs } : {}),
        },
      },
    }).connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer"] });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (e) => e.type === "session.ready");
    const send = (text: string, delivery: "auto" | "steer" = "steer") =>
      connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: text,
          delivery,
          input: { type: "message", content: [{ type: "text", text }] },
        },
      });
    const received = (...steers: string[]) =>
      expect
        .poll(() => prompts)
        .toMatchObject(["initial", ...steers].map((text) => ({ params: { prompt: [{ text }] } })));
    await send("initial", "auto");
    await received();
    const peer = harness.instances.at(-1)!;
    const notify = (update: SessionUpdate) =>
      peer.notify("session/update", { sessionId: "connector-session", update });
    const ends = () => events.filter((e) => e.type === "session.turn" && e.state !== "started");
    return {
      events,
      prompts,
      peer,
      notify,
      send,
      received,
      ends,
      assistantMessages: () =>
        events.flatMap((e) =>
          e.type === "timeline.item" && e.item.type === "assistant_message"
            ? [{ id: e.item.id, text: e.item.text }]
            : [],
        ),
      notices: () => events.flatMap((e) => (e.type === "session.notice" ? [e.notice] : [])),
      cancels: () => cancels,
      respond: (i: number, stopReason = "end_turn") => peer.respond(prompts[i]!, { stopReason }),
      reject: (i: number, options?: { code?: number; data?: unknown }) =>
        peer.reject(prompts[i]!, "model overloaded", options),
      tool: (toolCallId: string, status: "in_progress" | "completed") =>
        notify(
          status === "in_progress"
            ? { sessionUpdate: "tool_call", toolCallId, title: toolCallId, status }
            : { sessionUpdate: "tool_call_update", toolCallId, status },
        ),
      tools: () =>
        events.flatMap((e) =>
          e.type === "timeline.item" && e.item.type === "tool_call"
            ? [[e.item.callId, e.item.status]]
            : [],
        ),
      async reply(text: string, withId = true) {
        notify(textChunk(text, "agent_message_chunk", withId ? text : undefined));
        notify({ sessionUpdate: "usage_update", used: 150, size: 1000 });
        await waitForEvent(
          events,
          (e) =>
            e.type === "timeline.item" &&
            e.item.type === "assistant_message" &&
            e.item.text === text,
        );
        expect(ends()).toEqual([]);
      },
      async stop() {
        await connection.send({
          type: "session.interrupt",
          requestId: "stop",
          sessionId: "session-1",
        });
        await expect.poll(() => cancels).toBe(1);
      },
      async expectEnd(state: string) {
        await expect
          .poll(ends, { timeout: 3_000 })
          .toMatchObject([{ turnId: "acp:initial", state }]);
      },
    };
  }

  it.each([1, 2])(
    "ignores a superseded token limit with steer %i answering first",
    async (first) => {
      const t = await openTurn(undefined, 200);
      t.tool("worker", "in_progress");
      await t.send("A");
      await t.received("A");
      t.respond(0);
      await t.send("B");
      await t.received("A", "B");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        for (const i of [first, 3 - first]) t.respond(i, i === 1 ? "max_tokens" : "end_turn");
        await vi.advanceTimersByTimeAsync(500);
        expect(t.ends()).toEqual([]);
        expect(t.tools()).toEqual([["worker", "running"]]);
      } finally {
        vi.useRealTimers();
      }
      t.tool("worker", "completed");
      await t.reply("Worker result");
      await t.expectEnd("completed");
    },
  );

  it.each([1, 2])(
    "keeps a token limit if the newer steer is rejected, reply %i first",
    async (first) => {
      const t = await openTurn();
      t.tool("worker", "in_progress");
      await t.send("A");
      await t.received("A");
      t.respond(0);
      await t.send("B");
      await t.received("A", "B");
      for (const i of [first, 3 - first]) {
        if (i === 1) t.respond(i, "max_tokens");
        else t.reject(i);
      }
      await t.expectEnd("completed");
      expect(t.notices()).toMatchObject([{ id: "acp:steer-error:B" }]);
      expect(t.tools().at(-1)).toEqual(["worker", "completed"]);
    },
  );

  it.each([1, 2])(
    "drains a rejected steer without waiting for quiet, reply %i first",
    async (first) => {
      const t = await openTurn();
      await t.send("A");
      await t.received("A");
      t.respond(0);
      await t.send("B");
      await t.received("A", "B");
      for (const i of [first, 3 - first]) {
        if (i === 1) t.respond(i);
        else t.reject(i);
      }
      await t.expectEnd("completed");
      expect(t.notices()).toMatchObject([{ id: "acp:steer-error:B" }]);
    },
  );

  it("waits for the background reply when a later steer overlaps tool completion", async () => {
    const t = await openTurn(undefined, 200);
    t.tool("worker", "in_progress");
    await t.send("A");
    await t.received("A");
    // Drive both initial responses and drainNotifications under the same fake clock so
    // the turn is guaranteed to be in deferred state before B is sent.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      t.respond(0);
      t.respond(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(t.ends()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    await t.send("B");
    await t.received("A", "B");
    t.tool("worker", "completed");
    await t.reply("Steer reply", false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      t.respond(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(t.ends()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    await t.reply("Background result", false);
    await t.expectEnd("completed");
    const steerMessage = t.assistantMessages().find((m) => m.text === "Steer reply");
    const backgroundMessage = t.assistantMessages().find((m) => m.text === "Background result");
    expect(steerMessage).toBeDefined();
    expect(backgroundMessage).toBeDefined();
    expect(backgroundMessage?.id).not.toBe(steerMessage?.id);
  });

  it("separates an unlabelled background reply sent immediately after a steer response", async () => {
    const t = await openTurn(undefined, 40);
    t.tool("worker", "in_progress");
    await t.send("A");
    await t.received("A");
    t.respond(0);
    await t.reply("Steer reply", false);
    // The steer's end_turn, worker completion and the first background chunk arrive back to
    // back. Deferred mode starts from a drain timer, so run it on the fake clock: the
    // continuation below is then sent after deferred entry, and must join the same message.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      t.respond(1);
      t.tool("worker", "completed");
      t.notify(textChunk("Background ", "agent_message_chunk"));
      await vi.advanceTimersByTimeAsync(500);
      expect(t.ends()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    t.notify(textChunk("result", "agent_message_chunk"));
    t.notify({ sessionUpdate: "usage_update", used: 200, size: 1000 });
    await t.expectEnd("completed");
    const messages = t.assistantMessages();
    const steerMessage = messages.find((m) => m.text === "Steer reply");
    const backgroundMessage = messages.find((m) => m.text === "Background result");
    expect(steerMessage).toBeDefined();
    expect(backgroundMessage).toBeDefined();
    expect(backgroundMessage?.id).not.toBe(steerMessage?.id);
    expect(messages.some((m) => m.text.includes("Steer replyBackground"))).toBe(false);
  });

  it("reports accepted unsent steers before session.runtime_failed on unexpected transport close", async () => {
    const t = await openTurn();
    await t.send("A");
    await t.send("B");
    await t.received("A");
    t.peer.closeFromAgent();
    await waitForEvent(t.events, (e) => e.type === "session.runtime_failed");
    const noticeIndex = t.events.findIndex(
      (e) => e.type === "session.notice" && e.notice.id === "acp:steer-error:B",
    );
    const runtimeFailedIndex = t.events.findIndex((e) => e.type === "session.runtime_failed");
    expect(noticeIndex).toBeGreaterThanOrEqual(0);
    expect(runtimeFailedIndex).toBeGreaterThan(noticeIndex);
    expect(t.notices().filter((n) => n.id === "acp:steer-error:B")).toHaveLength(1);
  });

  it("keeps both workers running across an acknowledged steer and two more follow-ups", async () => {
    const t = await openTurn();
    t.tool("red", "in_progress");
    t.tool("blue", "in_progress");
    await t.send("A");
    await t.received("A");
    t.respond(0);
    await t.reply("Acknowledged A");
    expect(t.events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "A",
        result: { type: "steer", turnId: "acp:initial" },
      }),
    );
    await Promise.all([t.send("B"), t.send("C")]);
    await t.received("A", "B");
    t.respond(1);
    await t.received("A", "B", "C");
    t.respond(2);
    t.tool("blue", "completed");
    t.tool("red", "completed");
    await t.reply("Both workers finished.");
    t.respond(3);
    await t.expectEnd("completed");
    expect(t.cancels()).toBe(0);
    expect(t.tools()).toEqual([
      ["red", "running"],
      ["blue", "running"],
      ["blue", "completed"],
      ["red", "completed"],
    ]);
  });

  it("finishes immediately after the last reply when no tool is open", async () => {
    const t = await openTurn();
    await t.send("A");
    await t.received("A");
    t.respond(0);
    await t.reply("Short answer.");
    t.respond(1);
    await t.expectEnd("completed");
  });

  it("settles on the worker's final reply when it outlives both prompts", async () => {
    const t = await openTurn();
    t.tool("worker", "in_progress");
    await t.send("A");
    await t.received("A");
    t.respond(0);
    await t.reply("Still waiting for the worker.");
    t.respond(1);
    t.tool("worker", "completed");
    await t.reply("Worker finished.");
    await t.expectEnd("completed");
  });

  it("keeps the running tool on a single steer even if that steer answers first", async () => {
    const t = await openTurn();
    t.tool("cmd", "in_progress");
    await t.send("A");
    await t.received("A");
    t.respond(1);
    t.tool("cmd", "completed");
    t.respond(0);
    await t.expectEnd("completed");
    expect(t.tools()).toEqual([
      ["cmd", "running"],
      ["cmd", "completed"],
    ]);
    expect(t.cancels()).toBe(0);
  });

  it.each([0, 1])(
    "closes open tools on max_tokens with prompt %i answering first",
    async (first) => {
      const t = await openTurn();
      t.tool("cmd", "in_progress");
      await t.send("A");
      await t.received("A");
      for (const i of [first, 1 - first]) t.respond(i, i === 1 ? "max_tokens" : "end_turn");
      await t.expectEnd("completed");
      expect(t.tools()).toEqual([
        ["cmd", "running"],
        ["cmd", "completed"],
      ]);
    },
  );

  it.each([
    ["cancelled", "end_turn", "canceled"],
    ["max_tokens", "cancelled", "canceled"],
    ["max_tokens", "end_turn", "completed"],
  ])("drains out-of-order steers (%s, %s)", async (second, first, state) => {
    const t = await openTurn();
    t.tool("cmd", "in_progress");
    await t.send("A");
    await t.send("B");
    await t.received("A");
    t.respond(0);
    await t.received("A", "B");
    t.respond(2, second);
    await t.reply("Still draining A");
    t.respond(1, first);
    await t.expectEnd(state);
  });

  it("honors Stop while the last prompt's updates are draining", async () => {
    const t = await openTurn();
    t.tool("worker", "in_progress");
    await t.send("A");
    await t.received("A");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      t.respond(0);
      t.respond(1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await t.stop();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    await t.expectEnd("canceled");
    expect(t.tools()).toEqual([
      ["worker", "running"],
      ["worker", "canceled"],
    ]);
  });

  it.each([false, true])(
    "drains Stop without sending queued steers (handoff: %s)",
    async (handoff) => {
      const t = await openTurn();
      for (const id of ["A", "B", "C"]) await t.send(id);
      await t.received("A");
      if (handoff) {
        t.respond(0);
        await t.received("A", "B");
      }
      await t.stop();
      expect(t.notices().map((notice) => notice.id)).toEqual(
        handoff ? ["acp:steer-error:C"] : ["acp:steer-error:B", "acp:steer-error:C"],
      );
      t.respond(handoff ? 2 : 0, "cancelled");
      await t.reply("Stopping the follow-up.");
      t.respond(1, "cancelled");
      await t.expectEnd("canceled");
      expect(t.prompts).toHaveLength(handoff ? 3 : 2);
      expect(t.cancels()).toBe(1);
    },
  );

  it.each([
    ["error", "end_turn", "failed"],
    ["max_tokens", "cancelled", "canceled"],
  ])("reports an unsent steer after %s and drains the sent one", async (original, steer, state) => {
    const t = await openTurn();
    await t.send("A");
    await t.send("B");
    await t.received("A");
    if (original === "error") t.reject(0, { code: -32001 });
    else t.respond(0, original);
    t.respond(1, steer);
    await t.expectEnd(state);
    if (original === "error") {
      expect(t.ends()).toMatchObject([
        {
          state: "failed",
          error: {
            message: "model overloaded",
            code: "-32001",
          },
        },
      ]);
    }
    expect(t.prompts).toHaveLength(2);
    expect(t.notices()).toMatchObject([{ id: "acp:steer-error:B" }]);
  });

  it("does not send queued work past a cancellation already received on the wire", async () => {
    const t = await openTurn();
    await t.send("A");
    await t.send("B");
    await t.received("A");
    t.respond(0);
    t.respond(1, "cancelled");
    await t.expectEnd("canceled");
    expect(t.prompts).toHaveLength(2);
  });

  it("continues queued steers when an earlier steer hits its token limit", async () => {
    const t = await openTurn();
    await t.send("A");
    await t.send("B");
    await t.received("A");
    t.respond(1, "max_tokens");
    await t.received("A", "B");
    t.respond(0);
    t.respond(2);
    await t.expectEnd("completed");
  });

  const reasons = ["end_turn", "max_tokens", "refusal", "cancelled"];
  const pairs = reasons.flatMap((initial) => reasons.map((steer) => ({ initial, steer })));
  describe.each(pairs)("initial $initial, steer $steer", ({ initial, steer }) => {
    const replies = [initial, steer];
    it.each([
      [0, false],
      [1, false],
      [0, true],
      [1, true],
    ] as const)("merges both replies (first %i, Stop %s)", async (first, stop) => {
      const t = await openTurn([
        {
          turnEnd: ({ stopReason }) =>
            stopReason === "refusal" ? { state: "failed", error: { message: "refused" } } : null,
        },
      ]);
      await t.send("A");
      await t.send("B");
      await t.received("A");
      if (stop) await t.stop();
      for (const i of [first, 1 - first]) t.respond(i, replies[i]);

      const result = replies.includes("refusal") ? "failed" : "completed";
      const expected = stop || replies.includes("cancelled") ? "canceled" : result;
      const sendsB = expected === "completed" && initial === "end_turn";
      if (sendsB) {
        await t.received("A", "B");
        t.respond(2);
      }
      await t.expectEnd(expected);
      expect(t.prompts).toHaveLength(sendsB ? 3 : 2);
      expect(t.notices()).toMatchObject(sendsB ? [] : [{ id: "acp:steer-error:B" }]);
    });
  });

  it.each(["RPC", "transformer"])("releases the right steer after a %s error", async (source) => {
    const t = await openTurn([
      {
        turnEnd({ stopReason }) {
          if (stopReason === "refusal") throw new Error("model overloaded");
          return null;
        },
      },
    ]);
    for (const id of ["A", "B", "C"]) await t.send(id);
    await t.received("A");
    t.respond(0);
    await t.received("A", "B");
    if (source === "RPC") t.reject(2);
    else t.respond(2, "refusal");
    await t.received("A", "B", "C");
    t.respond(3);
    t.respond(1);
    await t.expectEnd("completed");
    expect(t.notices()).toMatchObject([
      { id: "acp:steer-error:B", description: expect.stringContaining("model overloaded") },
    ]);
  });

  it("honors a steer cancellation before the original reply", async () => {
    const t = await openTurn();
    await t.send("A");
    await t.received("A");
    t.respond(1, "cancelled");
    t.respond(0);
    await t.expectEnd("canceled");
  });

  it("retains a transformer failure from the steer when the original finishes normally", async () => {
    const t = await openTurn([
      {
        turnEnd: ({ stopReason, lastAssistantMessage }) =>
          stopReason === "end_turn" && lastAssistantMessage === "executor error"
            ? { state: "failed", error: { message: "executor error" } }
            : null,
      },
    ]);
    await t.send("A");
    await t.received("A");
    await t.reply("executor error");
    t.respond(1, "end_turn");
    t.respond(0, "max_tokens");
    await t.expectEnd("failed");
    expect(t.ends()).toMatchObject([{ error: { message: "executor error" } }]);
  });
});

const EXTENSION_HOST_CAPABILITIES = [
  "prompt.message",
  "prompt.steer",
  "session.configure",
  "session.persistence",
  "session.subsession",
  "session.metrics",
  "permission",
];

interface ExtensionProviderOptions {
  harness?: ConnectorHarnessOptions;
  transformers?: readonly AcpTransformer[];
  acpOptions?: AcpOptions;
  capabilities?: readonly string[];
}

async function connectExtensionProvider(options: ExtensionProviderOptions = {}) {
  const { connector, instances } = connectorHarness(options.harness);
  const connection = await runAcpProvider({
    id: "extensions",
    label: "Extensions",
    connector,
    transformers: options.transformers,
    acpOptions: options.acpOptions,
  }).connect({
    versions: [1],
    capabilities: [...(options.capabilities ?? EXTENSION_HOST_CAPABILITIES)],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  onTestFinished(() => connection.close());
  /** The agent instance serving the latest runtime. */
  const agent = () => instances.at(-1)!;
  return { connection, events, agent, instances };
}

async function openExtensionSession(
  options: ExtensionProviderOptions & {
    open?: Partial<Extract<ProviderInput, { type: "session.open" }>>;
  } = {},
) {
  const provider = await connectExtensionProvider(options);
  await provider.connection.send({ ...openInput(), ...options.open });
  await waitForEvent(provider.events, (event) => event.type === "session.ready");
  return provider;
}

/** Opens a session whose host can ask whether the agent may be stopped. */
async function openProbedSession(options: Parameters<typeof openExtensionSession>[0] = {}) {
  const provider = await openExtensionSession({
    capabilities: [...EXTENSION_HOST_CAPABILITIES, "session.can_stop_runtime"],
    ...options,
  });
  let probes = 0;
  async function canStop(): Promise<boolean> {
    const requestId = `can-stop-${++probes}`;
    await provider.connection.send({
      type: "session.can_stop_runtime",
      requestId,
      sessionId: "session-1",
    });
    const reply = await waitForEvent(
      provider.events,
      (event) => event.type === "session.can_stop_runtime" && event.requestId === requestId,
    );
    if (reply.type !== "session.can_stop_runtime") throw new Error("Unexpected reply");
    return reply.canStop;
  }
  return { ...provider, canStop };
}

function sendPrompt(
  connection: ProviderConnection,
  clientMessageId: string,
  delivery: "auto" | "steer" = "auto",
) {
  return connection.send({
    type: "session.prompt",
    sessionId: "session-1",
    prompt: {
      clientMessageId,
      delivery,
      input: { type: "message", content: [{ type: "text", text: clientMessageId }] },
    },
  });
}

/** Keeps every `session/prompt` unanswered so a test can act while the turn runs. */
const holdPrompts: ConnectorHarnessOptions = {
  handleRequest: (_instance, request) => request.method === "session/prompt",
};

function heldPrompt(instance: ConnectorInstance): AcpRequestMessage {
  return instance.requests.find((request) => request.method === "session/prompt")!;
}

function notifySession(
  instance: ConnectorInstance,
  update: unknown,
  sessionId = "connector-session",
) {
  instance.notify("session/update", { sessionId, update });
}

function textUpdate(text: string) {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

function turnEnded(events: ProviderEvent[], turnId: string) {
  return waitForEvent(
    events,
    (event) =>
      event.type === "session.turn" && event.turnId === turnId && event.state !== "started",
  );
}

function permissionRequests(events: ProviderEvent[]) {
  return events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
}

/** Answers `_vendor/ask` with the user's decision, recording what it returned. */
function askingTransformer() {
  const answers: ProviderPermissionResponse[] = [];
  const transformer: AcpTransformer = {
    async request(request, context) {
      if (request.method !== "_vendor/ask") return { handled: false };
      const answer = await context.promptPermission({
        name: "vendor_question",
        kind: "question",
        title: "Continue?",
      });
      answers.push(answer);
      return { handled: true, result: { outcome: answer.behavior } };
    },
  };
  return { transformer, answers };
}

describe("ACP agent extension requests", () => {
  it("gives a request to the first transformer that handles it and rejects unknown ones", async () => {
    const seen: string[] = [];
    const passes: AcpTransformer = {
      async request(request) {
        seen.push(request.method);
        return { handled: false };
      },
    };
    const reachedAfter: string[] = [];
    const trailing: AcpTransformer = {
      async request(request) {
        reachedAfter.push(request.method);
        return { handled: false };
      },
    };
    const answers: AcpTransformer = {
      async request(request) {
        if (request.method !== "_vendor/echo") return { handled: false };
        return { handled: true, result: { echoed: request.params } };
      },
    };
    const { agent } = await openExtensionSession({ transformers: [passes, answers, trailing] });

    await expect(agent().request("_vendor/echo", { value: 1 })).resolves.toEqual({
      echoed: { value: 1 },
    });
    await expect(agent().request("_vendor/missing", {})).rejects.toThrow("Method not found");
    expect(seen).toEqual(["_vendor/echo", "_vendor/missing"]);
    expect(reachedAfter).toEqual(["_vendor/missing"]);
  });

  it("answers the agent with the user's decision", async () => {
    const asking = askingTransformer();
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [asking.transformer],
    });
    await sendPrompt(connection, "m-1");
    await waitForEvent(events, (event) => event.type === "session.turn");

    const reply = agent().request("_vendor/ask", {});
    await waitForEvent(events, (event) => event.type === "session.permission");
    const [permission] = permissionRequests(events);
    expect(permission).toMatchObject({ kind: "question", title: "Continue?" });
    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: permission.id,
      response: { behavior: "allow" },
    });

    await expect(reply).resolves.toEqual({ outcome: "allow" });
    expect(events).toContainEqual({
      type: "session.permission_resolved",
      sessionId: "session-1",
      permissionId: permission.id,
    });
  });

  it("denies a pending question when the user stops the turn", async () => {
    const asking = askingTransformer();
    const { connection, events, agent } = await openExtensionSession({
      harness: {
        ...holdPrompts,
        handleMessage(instance, message) {
          if (!("method" in message) || message.method !== "session/cancel") return false;
          instance.respond(heldPrompt(instance), { stopReason: "cancelled" });
          return true;
        },
      },
      transformers: [asking.transformer],
    });
    await sendPrompt(connection, "m-1");
    await waitForEvent(events, (event) => event.type === "session.turn");
    const reply = agent().request("_vendor/ask", {});
    await waitForEvent(events, (event) => event.type === "session.permission");

    await connection.send({
      type: "session.interrupt",
      requestId: "stop-1",
      sessionId: "session-1",
    });

    await expect(reply).resolves.toEqual({ outcome: "deny" });
    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "canceled" });
    expect(events.some((event) => event.type === "session.permission_resolved")).toBe(true);
  });

  it("denies a question asked between turns when the user stops", async () => {
    const asking = askingTransformer();
    const { connection, events, agent } = await openExtensionSession({
      transformers: [asking.transformer],
    });
    const reply = agent().request("_vendor/ask", {});
    await waitForEvent(events, (event) => event.type === "session.permission");

    await connection.send({
      type: "session.interrupt",
      requestId: "stop-1",
      sessionId: "session-1",
    });

    await expect(reply).resolves.toEqual({ outcome: "deny" });
  });

  it.each<{
    ending: string;
    end(provider: Awaited<ReturnType<typeof openExtensionSession>>): Promise<void> | void;
  }>([
    { ending: "agent disconnects", end: ({ agent }) => agent().closeFromAgent() },
    {
      ending: "session closes",
      end: ({ connection }) =>
        connection.send({ type: "session.close", requestId: "close-1", sessionId: "session-1" }),
    },
  ])("denies a pending question when the $ending", async ({ end }) => {
    const asking = askingTransformer();
    const provider = await openExtensionSession({ transformers: [asking.transformer] });
    void provider.agent().request("_vendor/ask", {});
    await waitForEvent(provider.events, (event) => event.type === "session.permission");

    await end(provider);

    await expect.poll(() => asking.answers).toEqual([{ behavior: "deny" }]);
  });

  it("denies at once while no session can show the question", async () => {
    const asking = askingTransformer();
    let duringOpen: Promise<unknown> | undefined;
    const { events } = await openExtensionSession({
      harness: {
        handleRequest(instance, request) {
          if (request.method !== "session/new") return false;
          duringOpen = instance.request("_vendor/ask", {});
          void duringOpen.then(() =>
            instance.respond(request, { sessionId: "connector-session", configOptions: [] }),
          );
          return true;
        },
      },
      transformers: [asking.transformer],
    });

    await expect(duringOpen).resolves.toEqual({ outcome: "deny" });
    expect(permissionRequests(events)).toEqual([]);
  });

  it("publishes configuration changed while handling a request", async () => {
    const modeOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "plan",
      options: [
        { name: "Plan", value: "plan" },
        { name: "Build", value: "build" },
      ],
    };
    const { events, agent } = await openExtensionSession({
      harness: { configOptions: [modeOption] },
      transformers: [
        {
          async request(_request, context: AcpRequestContext) {
            await context.config.set("mode", "build");
            return { handled: true, result: {} };
          },
        },
      ],
    });

    await agent().request("_vendor/approve_plan", {});

    expect(events.findLast((event) => event.type === "session.config")).toMatchObject({
      config: { mode: "build" },
    });
  });

  it.each<{
    timing: string;
    startTurn(provider: Awaited<ReturnType<typeof openExtensionSession>>): Promise<void>;
  }>([
    {
      timing: "during a turn",
      startTurn: async ({ connection, agent }) => {
        await sendPrompt(connection, "m-1");
        await expect.poll(() => heldPrompt(agent())).toBeTruthy();
      },
    },
    { timing: "between turns", startTurn: async () => {} },
  ])(
    "denies a question asked after the user stopped a request made $timing",
    async ({ startTurn }) => {
      let resume = () => {};
      const resumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let received = false;
      const asking = askingTransformer();
      const delayed: AcpTransformer = {
        async request(request, context) {
          received = true;
          await resumed;
          return asking.transformer.request!(request, context);
        },
      };
      const provider = await openExtensionSession({
        harness: {
          ...holdPrompts,
          handleMessage(instance, message) {
            if (!("method" in message) || message.method !== "session/cancel") return false;
            const prompts = instance.requests.filter(({ method }) => method === "session/prompt");
            for (const prompt of prompts) instance.respond(prompt, { stopReason: "cancelled" });
            return true;
          },
        },
        transformers: [delayed],
      });
      const { connection, events, agent } = provider;
      await startTurn(provider);
      const reply = agent().request("_vendor/ask", {});
      await expect.poll(() => received).toBe(true);

      await connection.send({
        type: "session.interrupt",
        requestId: "stop-1",
        sessionId: "session-1",
      });
      await waitForEvent(
        events,
        (event) => event.type === "request.completed" && event.requestId === "stop-1",
      );
      resume();

      await expect(reply).resolves.toEqual({ outcome: "deny" });
      expect(permissionRequests(events)).toEqual([]);
    },
  );

  it("keeps a setting a request changed while a configuration change was failing", async () => {
    const values: Record<string, string> = { mode: "plan", first: "off", second: "off" };
    const choices = ["plan", "build", "off", "on"].map((value) => ({ name: value, value }));
    const options = () =>
      Object.entries(values).map(([id, currentValue]) => ({
        id,
        name: id,
        category: id === "mode" ? "mode" : "other",
        type: "select",
        currentValue,
        options: choices,
      }));
    let heldChange: AcpRequestMessage | undefined;
    let requestReceived = false;
    const { connection, events, agent } = await openExtensionSession({
      harness: {
        handleRequest(instance, request) {
          if (request.method === "session/new") {
            instance.respond(request, {
              sessionId: "connector-session",
              configOptions: options(),
            });
            return true;
          }
          if (request.method !== "session/set_config_option") return false;
          const { configId, value } = request.params as { configId: string; value: string };
          if (configId === "second") {
            instance.reject(request, "second is unavailable");
            return true;
          }
          values[configId] = value;
          if (configId === "first" && value === "on") heldChange = request;
          else instance.respond(request, { configOptions: options() });
          return true;
        },
      },
      transformers: [
        {
          async request(_request, context: AcpRequestContext) {
            requestReceived = true;
            await context.config.set("mode", "build");
            return { handled: true, result: {} };
          },
        },
      ],
    });

    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "session-1",
      changes: { providerOptions: { first: "on", second: "on" } },
    });
    await expect.poll(() => heldChange).toBeTruthy();
    const reply = agent().request("_vendor/approve_plan", {});
    await expect.poll(() => requestReceived).toBe(true);
    agent().respond(heldChange!, { configOptions: options() });
    await waitForEvent(
      events,
      (event) => event.type === "request.failed" && event.requestId === "configure-1",
    );
    await reply;

    expect(values).toEqual({ mode: "build", first: "off", second: "off" });
    expect(events.findLast((event) => event.type === "session.config")).toMatchObject({
      config: { mode: "build" },
    });
  });

  it("withdraws a question from between turns when the user stops the next turn", async () => {
    const asking = askingTransformer();
    const { connection, events, agent } = await openExtensionSession({
      harness: {
        ...holdPrompts,
        handleMessage(instance, message) {
          if (!("method" in message) || message.method !== "session/cancel") return false;
          instance.respond(heldPrompt(instance), { stopReason: "cancelled" });
          return true;
        },
      },
      transformers: [asking.transformer],
    });
    const reply = agent().request("_vendor/ask", {});
    await waitForEvent(events, (event) => event.type === "session.permission");
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await connection.send({
      type: "session.interrupt",
      requestId: "stop-1",
      sessionId: "session-1",
    });

    await expect(reply).resolves.toEqual({ outcome: "deny" });
  });
});

describe("ACP promptFormElicitation", () => {
  function formElicitingTransformer(hooks?: {
    onEnter?: () => void;
    beforePrompt?: () => Promise<void>;
  }) {
    const outcomes: AcpFormElicitationResult[] = [];
    const transformer: AcpTransformer = {
      async request(request, context) {
        if (request.method !== "_vendor/elicit") return { handled: false };
        hooks?.onEnter?.();
        await hooks?.beforePrompt?.();
        const params = request.params as AcpFormElicitationRequest;
        const response = await context.promptFormElicitation(params);
        outcomes.push(response);
        return { handled: true, result: response };
      },
    };
    return { transformer, outcomes };
  }

  const richSchema: Record<string, JsonValue> = {
    type: "object",
    required: ["name", "confirm", "env", "targets"],
    properties: {
      name: { type: "string", title: "Name", description: "Release name" },
      confirm: { type: "boolean", title: "Confirm", description: "Proceed?" },
      env: {
        type: "string",
        title: "Environment",
        description: "Target env",
        enum: ["staging", "prod"],
      },
      targets: {
        type: "array",
        title: "Targets",
        description: "Platforms",
        items: {
          anyOf: [
            { const: "web", title: "Web" },
            { const: "ios", title: "iOS" },
          ],
        },
        minItems: 1,
      },
    },
  };

  /** A session whose running turn has a form waiting on the question card. */
  async function openPendingForm(harness: ConnectorHarnessOptions = holdPrompts) {
    const form = formElicitingTransformer();
    const session = await openExtensionSession({ harness, transformers: [form.transformer] });
    await sendPrompt(session.connection, "m-1");
    await waitForEvent(session.events, (event) => event.type === "session.turn");
    const reply = session.agent().request("_vendor/elicit", {
      title: "deploy-mcp",
      message: "Configure deployment",
      requestedSchema: richSchema,
    });
    await waitForEvent(session.events, (event) => event.type === "session.permission");
    const [permission] = permissionRequests(session.events);
    return { ...session, reply, permission, outcomes: form.outcomes };
  }

  it("accepts string, boolean, enum, and multi-select fields with explicit title", async () => {
    const { connection, events, reply, permission } = await openPendingForm();
    expect(permission).toMatchObject({
      name: "Question",
      kind: "question",
      title: "deploy-mcp",
      description: "Configure deployment",
    });

    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: permission.id,
      response: {
        behavior: "allow",
        updatedInput: {
          answers: {
            Name: "release-1",
            Confirm: "Yes",
            Environment: "prod",
            Targets: "Web, iOS",
          },
        },
      },
    });

    await expect(reply).resolves.toEqual({
      action: "accept",
      content: {
        name: "release-1",
        confirm: true,
        env: "prod",
        targets: ["web", "ios"],
      },
    });
    expect(events).toContainEqual({
      type: "session.permission_resolved",
      sessionId: "session-1",
      permissionId: permission.id,
    });
  });

  it("declines when the user denies the form", async () => {
    const { connection, reply, permission } = await openPendingForm();

    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: permission.id,
      response: { behavior: "deny" },
    });

    await expect(reply).resolves.toEqual({ action: "decline" });
  });

  it("cancels a pending form when the user stops the turn", async () => {
    const { connection, events, reply } = await openPendingForm({
      ...holdPrompts,
      handleMessage(instance, message) {
        if (!("method" in message) || message.method !== "session/cancel") return false;
        instance.respond(heldPrompt(instance), { stopReason: "cancelled" });
        return true;
      },
    });

    await connection.send({
      type: "session.interrupt",
      requestId: "stop-1",
      sessionId: "session-1",
    });

    await expect(reply).resolves.toEqual({ action: "cancel" });
    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "canceled" });
    expect(events.some((event) => event.type === "session.permission_resolved")).toBe(true);
  });

  it("cancels a pending form when the turn ends", async () => {
    const { events, agent, reply } = await openPendingForm();

    agent().respond(heldPrompt(agent()), { stopReason: "end_turn" });

    await expect(reply).resolves.toEqual({ action: "cancel" });
    expect(events.some((event) => event.type === "session.permission_resolved")).toBe(true);
  });

  it("cancels a pending form when the connection closes", async () => {
    const { connection, reply } = await openPendingForm();

    await connection.close();

    await expect(reply).resolves.toEqual({ action: "cancel" });
  });

  it("cancels a pending form when the agent disconnects", async () => {
    const { events, agent, outcomes } = await openPendingForm();

    agent().closeFromAgent();

    await waitForEvent(events, (event) => event.type === "session.runtime_failed");
    await expect.poll(() => outcomes).toEqual([{ action: "cancel" }]);
  });

  it("cancels an open form when the agent withdraws the request", async () => {
    const { events, agent, reply, permission } = await openPendingForm();

    agent().notify("$/cancel_request", { requestId: agent().lastRequestId });

    await expect(reply).resolves.toEqual({ action: "cancel" });
    expect(events).toContainEqual({
      type: "session.permission_resolved",
      sessionId: "session-1",
      permissionId: permission.id,
    });
  });

  it("shows no form for a request withdrawn while the handler is still working", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [
        formElicitingTransformer({ onEnter: entered.resolve, beforePrompt: () => gate.promise })
          .transformer,
      ],
    });
    await sendPrompt(connection, "m-1");
    await waitForEvent(events, (event) => event.type === "session.turn");
    const reply = agent().request("_vendor/elicit", {
      message: "Withdrawn form",
      requestedSchema: richSchema,
    });
    const requestId = agent().lastRequestId;
    await entered.promise;

    agent().notify("$/cancel_request", { requestId });
    // A later round trip proves the client has read the withdrawal.
    await expect(agent().request("_vendor/unhandled", {})).rejects.toThrow();
    gate.resolve();

    await expect(reply).resolves.toEqual({ action: "cancel" });
    expect(permissionRequests(events)).toEqual([]);
  });

  it("auto-declines unsupported schemas and out-of-turn requests without prompting", async () => {
    let duringOpen: Promise<unknown> | undefined;
    const openSessionResult = await openExtensionSession({
      harness: {
        handleRequest(instance, request) {
          if (request.method !== "session/new") return false;
          duringOpen = instance.request("_vendor/elicit", {
            message: "During open",
            requestedSchema: richSchema,
          });
          void duringOpen.then(() =>
            instance.respond(request, { sessionId: "connector-session", configOptions: [] }),
          );
          return true;
        },
      },
      transformers: [formElicitingTransformer().transformer],
    });

    await expect(duringOpen).resolves.toEqual({ action: "decline" });
    await expect(
      openSessionResult.agent().request("_vendor/elicit", {
        message: "While idle",
        requestedSchema: richSchema,
      }),
    ).resolves.toEqual({ action: "decline" });
    expect(permissionRequests(openSessionResult.events)).toEqual([]);

    const active = await openExtensionSession({
      harness: holdPrompts,
      transformers: [formElicitingTransformer().transformer],
    });
    await sendPrompt(active.connection, "m-1");
    await waitForEvent(active.events, (event) => event.type === "session.turn");

    for (const requestedSchema of [
      { type: "object", properties: { count: { type: "number" } } },
      { type: "object", properties: { count: { type: "integer" } } },
      { type: "object", properties: {} },
    ]) {
      await expect(
        active.agent().request("_vendor/elicit", {
          message: "Unsupported",
          requestedSchema,
        }),
      ).resolves.toEqual({ action: "decline" });
    }
    expect(permissionRequests(active.events)).toEqual([]);
  });

  it("cancels when the turn ends or stops while the handler is still working", async () => {
    async function openGatedElicitation(
      turnId: string,
      harness: ConnectorHarnessOptions = holdPrompts,
    ) {
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const session = await openExtensionSession({
        harness,
        transformers: [
          formElicitingTransformer({
            onEnter: entered.resolve,
            beforePrompt: () => gate.promise,
          }).transformer,
        ],
      });
      await sendPrompt(session.connection, turnId);
      await waitForEvent(session.events, (event) => event.type === "session.turn");
      const reply = session.agent().request("_vendor/elicit", {
        message: "Delayed form",
        requestedSchema: richSchema,
      });
      await entered.promise;
      return { ...session, reply, release: gate.resolve };
    }

    const ended = await openGatedElicitation("m-1");
    ended.agent().respond(heldPrompt(ended.agent()), { stopReason: "end_turn" });
    await turnEnded(ended.events, "acp:m-1");
    ended.release();

    await expect(ended.reply).resolves.toEqual({ action: "cancel" });
    expect(permissionRequests(ended.events)).toEqual([]);

    const stopped = await openGatedElicitation("m-2", {
      ...holdPrompts,
      handleMessage(instance, message) {
        if (!("method" in message) || message.method !== "session/cancel") return false;
        instance.respond(heldPrompt(instance), { stopReason: "cancelled" });
        return true;
      },
    });
    await stopped.connection.send({
      type: "session.interrupt",
      requestId: "stop-2",
      sessionId: "session-1",
    });
    await turnEnded(stopped.events, "acp:m-2");
    stopped.release();

    await expect(stopped.reply).resolves.toEqual({ action: "cancel" });
    expect(permissionRequests(stopped.events)).toEqual([]);
  });

  it("admits no new question once session.close has started", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const closeRequested = Promise.withResolvers<void>();
    let finishClose: (() => void) | undefined;
    const lateAsker: AcpTransformer = {
      async request(request, context) {
        if (request.method !== "_vendor/ask_late") return { handled: false };
        entered.resolve();
        await gate.promise;
        const permission = await context.promptPermission({
          name: "vendor_question",
          kind: "question",
          title: "Continue?",
        });
        const form = await context.promptFormElicitation({
          message: "Late form",
          requestedSchema: richSchema,
        });
        return { handled: true, result: { permission: permission.behavior, form: form.action } };
      },
    };
    const { connection, events, agent } = await openExtensionSession({
      harness: {
        handleRequest(instance, request) {
          if (request.method === "session/prompt") return true;
          if (request.method !== "session/close") return false;
          finishClose = () => instance.respond(request, {});
          closeRequested.resolve();
          return true;
        },
      },
      transformers: [lateAsker],
    });
    await sendPrompt(connection, "m-1");
    await waitForEvent(events, (event) => event.type === "session.turn");
    const delayed = agent().request("_vendor/ask_late", {});
    await entered.promise;

    await connection.send({ type: "session.close", requestId: "close-1", sessionId: "session-1" });
    await closeRequested.promise;
    gate.resolve();

    await expect(delayed).resolves.toEqual({ permission: "deny", form: "cancel" });
    await expect(
      agent().request("session/request_permission", {
        sessionId: "connector-session",
        toolCall: { toolCallId: "call-1", title: "Run command" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      }),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    await expect(
      agent().request("elicitation/create", {
        sessionId: "connector-session",
        mode: "form",
        message: "Standard form",
        requestedSchema: richSchema,
      }),
    ).resolves.toEqual({ action: "cancel" });
    expect(permissionRequests(events)).toEqual([]);
    finishClose?.();
  });

  // Writes with `fs` because closing fd 1 under `process.stdout` would leave that stream broken.
  const pipeClosingAgent = `const fs = require("node:fs");
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => fs.writeSync(1, JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion } });
  else if (method === "session/new") send({ id, result: { sessionId: "native-pipe" } });
  else if (method === "session/cancel") send({ id: "ask", method: "_vendor/ask_after_pipe" });
  else if (method === "session/prompt") {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "on it" } };
    send({ method: "session/update", params: { sessionId: "native-pipe", update } });
  } else if (method === "_vendor/close_pipe") fs.closeSync(1);
});
`;

  /** An agent process that stays alive after closing its output pipe on `_vendor/close_pipe`. */
  async function openPipeClosingSession(transformer: AcpTransformer, acpOptions?: AcpOptions) {
    const executable = await fakeAcp(pipeClosingAgent);
    const connection = await runAcpProvider({
      id: "pipe-closing",
      label: "Pipe Closing",
      command: [process.execPath, executable],
      transformers: [transformer],
      acpOptions,
    }).connect({ versions: [1], capabilities: EXTENSION_HOST_CAPABILITIES });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    onTestFinished(() => connection.close());
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    return { connection, events };
  }

  // On Windows, closing a child's stdout does not reach the parent until the child exits.
  it.skipIf(process.platform === "win32")(
    "asks nothing after the agent closes its pipe and before it exits",
    async () => {
      const answers: unknown[] = [];
      const { connection, events } = await openPipeClosingSession({
        async request(request, context) {
          if (request.method !== "_vendor/ask_after_pipe") return { handled: false };
          await context.request("_vendor/close_pipe", {}).catch(() => undefined);
          answers.push(
            await context.promptPermission({
              name: "vendor_question",
              kind: "question",
              title: "Continue?",
            }),
            await context.promptFormElicitation({
              message: "After the pipe",
              requestedSchema: richSchema,
            }),
          );
          return { handled: true, result: {} };
        },
      });

      // Stop while idle reaches the agent, which asks with no turn to end.
      await connection.send({
        type: "session.interrupt",
        requestId: "stop-1",
        sessionId: "session-1",
      });

      await expect.poll(() => answers).toEqual([{ behavior: "deny" }, { action: "cancel" }]);
      expect(permissionRequests(events)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32").each<[string, AcpOptions | undefined]>([
    ["without deferred turns", undefined],
    ["that steers pending prompts", { deferTurnOnRunningTools: { steerPendingPrompt: true } }],
  ])(
    "fails an in-flight steer when the pipe closes before the agent exits, for a provider %s",
    async (_label, acpOptions) => {
      const { connection, events } = await openPipeClosingSession(
        {
          async steer(_prompt, context) {
            await context.request("_vendor/close_pipe", {}).catch(() => undefined);
            return "pass";
          },
        },
        acpOptions,
      );
      await sendPrompt(connection, "m-1");
      await waitForEvent(
        events,
        (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
      );

      await sendPrompt(connection, "m-2", "steer");

      const result = await waitForEvent(
        events,
        (event) => event.type === "session.prompt_result" && event.clientMessageId === "m-2",
      );
      expect(result).toMatchObject({ result: { type: "failed" } });
    },
  );

  it("gives request handlers the native session id once the agent has opened the session", async () => {
    const seen: Array<string | undefined> = [];
    let duringOpen: Promise<unknown> | undefined;
    const { agent } = await openExtensionSession({
      harness: {
        handleRequest(instance, request) {
          if (request.method !== "session/new") return false;
          duringOpen = instance.request("_vendor/whoami", {});
          void duringOpen.then(() =>
            instance.respond(request, { sessionId: "connector-session", configOptions: [] }),
          );
          return true;
        },
      },
      transformers: [
        {
          async request(request, context) {
            if (request.method !== "_vendor/whoami") return { handled: false };
            seen.push(context.nativeSessionId);
            return { handled: true, result: {} };
          },
        },
      ],
    });

    await duringOpen;
    await agent().request("_vendor/whoami", {});

    expect(seen).toEqual([undefined, "connector-session"]);
  });
});

describe("ACP notifications from other native sessions", () => {
  function observingTransformer() {
    const observed: Array<{ method: string; params: JsonValue }> = [];
    const handled: string[] = [];
    const transformer: AcpTransformer = {
      createSessionObserver: () => ({
        onNotification: (notification) => observed.push(notification),
      }),
      notification(notification) {
        handled.push(notification.method);
        return null;
      },
    };
    return { transformer, observed, handled };
  }

  it("delivers them to observers and keeps them out of the session", async () => {
    const observing = observingTransformer();
    const { events, agent } = await openExtensionSession({
      transformers: [observing.transformer],
    });

    notifySession(agent(), textUpdate("child text"), "child-session");
    notifySession(
      agent(),
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "child-only", description: "Child" }],
      },
      "child-session",
    );
    agent().notify("_vendor/child", { sessionId: "child-session" });
    agent().notify("_vendor/parent", { sessionId: "connector-session" });
    notifySession(agent(), textUpdate("parent text"));
    await waitForEvent(events, (event) => event.type === "timeline.item");

    expect(observing.observed.map((notification) => notification.method)).toEqual([
      "session/update",
      "session/update",
      "_vendor/child",
      "_vendor/parent",
      "session/update",
    ]);
    expect(observing.handled).toEqual(["_vendor/parent"]);
    expect(events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []))).toEqual(
      [expect.objectContaining({ type: "assistant_message", text: "parent text" })],
    );
    expect(events.some((event) => event.type === "session.commands")).toBe(false);
  });

  it("delivers the ones replayed during session/load once observers exist", async () => {
    const observing = observingTransformer();
    await openExtensionSession({
      harness: {
        capabilities: { loadSession: true },
        handleRequest(instance, request) {
          if (request.method !== "session/load") return false;
          notifySession(instance, textUpdate("replayed child text"), "child-session");
          instance.respond(request, {});
          return true;
        },
      },
      transformers: [observing.transformer],
      open: {
        history: "replay",
        persistence: { version: 1, data: { sessionId: "connector-session" } },
      },
    });

    expect(observing.observed).toEqual([
      {
        method: "session/update",
        params: { sessionId: "child-session", update: textUpdate("replayed child text") },
      },
    ]);
  });

  it("holds notifications naming a session until the new session has an id", async () => {
    const observing = observingTransformer();
    await openExtensionSession({
      harness: {
        handleRequest(instance, request) {
          if (request.method !== "session/new") return false;
          instance.notify("_vendor/child", { sessionId: "child-session" });
          instance.notify("_vendor/parent", { sessionId: "connector-session" });
          instance.respond(request, { sessionId: "connector-session", configOptions: [] });
          return true;
        },
      },
      transformers: [observing.transformer],
    });

    expect(observing.handled).toEqual(["_vendor/parent"]);
    expect(observing.observed.map((notification) => notification.method)).toEqual([
      "_vendor/child",
      "_vendor/parent",
    ]);
  });
});

describe("ACP vendor usage and metrics updates", () => {
  const reporting: AcpTransformer = {
    notification(notification) {
      if (notification.method !== "_vendor/usage") return null;
      return [
        { type: "usage", usage: { outputTokens: 7 } },
        { type: "metrics", metrics: [{ label: "Credits", value: "3" }] },
      ];
    },
  };

  it("merges usage over earlier usage and publishes metrics", async () => {
    const { events, agent } = await openExtensionSession({ transformers: [reporting] });

    notifySession(agent(), { sessionUpdate: "usage_update", used: 10, size: 100 });
    await waitForEvent(events, (event) => event.type === "session.usage");
    agent().notify("_vendor/usage", {});
    await waitForEvent(events, (event) => event.type === "session.metrics");

    expect(events.findLast((event) => event.type === "session.usage")).toMatchObject({
      usage: { contextWindowUsedTokens: 10, contextWindowMaxTokens: 100, outputTokens: 7 },
    });
    expect(events.find((event) => event.type === "session.metrics")).toEqual({
      type: "session.metrics",
      sessionId: "session-1",
      metrics: [{ label: "Credits", value: "3" }],
    });
  });

  it("drops metrics for a host that does not support them", async () => {
    const { events, agent } = await openExtensionSession({
      transformers: [reporting],
      capabilities: ["prompt.message"],
    });

    agent().notify("_vendor/usage", {});
    notifySession(agent(), textUpdate("after metrics"));
    await waitForEvent(events, (event) => event.type === "timeline.item");

    expect(events.some((event) => event.type === "session.usage")).toBe(true);
    expect(events.some((event) => event.type === "session.metrics")).toBe(false);
  });

  it("ends a deferred follow-up reply on vendor usage", async () => {
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [reporting],
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 10, quietLimitMs: 600_000 },
      },
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();
    notifySession(agent(), {
      sessionUpdate: "tool_call",
      toolCallId: "background",
      title: "Background",
      status: "in_progress",
    });
    agent().respond(heldPrompt(agent()), { stopReason: "end_turn" });
    notifySession(agent(), {
      sessionUpdate: "tool_call_update",
      toolCallId: "background",
      status: "completed",
    });
    notifySession(agent(), textUpdate("background finished"));
    agent().notify("_vendor/usage", {});

    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "completed" });
  });
});

describe("ACP initialize and authentication options", () => {
  const authRequired = { code: -32000 };

  it("sends extension client capabilities on initialize", async () => {
    const { instances } = await connectExtensionProvider({
      acpOptions: { clientCapabilities: { meta: { vendor: { questions: true } } } },
    });

    expect(instances[0].requests[0].params).toMatchObject({
      clientCapabilities: {
        elicitation: { form: {} },
        _meta: { vendor: { questions: true } },
      },
    });
  });

  /** Advertises one auth method and refuses `refusals` session requests with auth_required. */
  function authenticatingAgent(refusals: number): ConnectorHarnessOptions {
    let refused = 0;
    return {
      capabilities: { loadSession: true },
      handleRequest(instance, request) {
        if (request.method === "initialize") {
          instance.respond(request, {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: { loadSession: true },
            authMethods: [{ id: "cached", name: "Cached token" }],
          });
          return true;
        }
        if (request.method === "authenticate") {
          instance.respond(request, {});
          return true;
        }
        const opensSession = request.method === "session/new" || request.method === "session/load";
        if (!opensSession || refused >= refusals) return false;
        refused += 1;
        instance.reject(request, "Authentication required", authRequired);
        return true;
      },
    };
  }

  const methods = (instance: ConnectorInstance) => instance.requests.map(({ method }) => method);

  it("authenticates after initialize with the selected method", async () => {
    const { agent } = await openExtensionSession({
      harness: authenticatingAgent(0),
      acpOptions: {
        selectAuthMethod: ({ authMethods, trigger }) =>
          trigger === "initialize" ? authMethods[0]?.id : null,
      },
    });

    expect(methods(agent())).toEqual(["initialize", "authenticate", "session/new"]);
    expect(agent().requests[1].params).toEqual({ methodId: "cached" });
  });

  it.each([
    ["session/new", {}],
    ["session/load", { persistence: { version: 1, data: { sessionId: "connector-session" } } }],
  ])("authenticates and retries a refused %s", async (method, open) => {
    const { agent } = await openExtensionSession({
      harness: authenticatingAgent(1),
      acpOptions: {
        selectAuthMethod: ({ trigger }) => (trigger === "auth_required" ? "cached" : null),
      },
      open,
    });

    expect(methods(agent())).toEqual(["initialize", method, "authenticate", method]);
  });

  it("retries only once when the agent keeps refusing", async () => {
    const { connection, events, agent } = await connectExtensionProvider({
      harness: authenticatingAgent(Number.POSITIVE_INFINITY),
      acpOptions: {
        selectAuthMethod: ({ trigger }) => (trigger === "auth_required" ? "cached" : null),
      },
    });

    await connection.send(openInput());

    expect(await waitForEvent(events, (event) => event.type === "request.failed")).toMatchObject({
      error: { code: "-32000" },
    });
    expect(methods(agent())).toEqual(["initialize", "session/new", "authenticate", "session/new"]);
  });

  it("completes connection close while authenticate reply is held", async () => {
    let authRequest: AcpRequestMessage | null = null;
    const { connection, events, agent } = await connectExtensionProvider({
      harness: {
        handleRequest(instance, request) {
          if (request.method === "initialize") {
            instance.respond(request, {
              protocolVersion: PROTOCOL_VERSION,
              agentCapabilities: {},
              authMethods: [{ id: "cached", name: "Cached token" }],
            });
            return true;
          }
          if (request.method === "session/new") {
            instance.reject(request, "Authentication required", authRequired);
            return true;
          }
          if (request.method === "authenticate") {
            authRequest = request;
            return true;
          }
          return false;
        },
      },
      acpOptions: {
        selectAuthMethod: ({ trigger }) => (trigger === "auth_required" ? "cached" : null),
      },
    });

    await connection.send(openInput());
    await expect.poll(() => authRequest).not.toBeNull();

    await connection.close();

    expect(agent()).toMatchObject({ readsCanceled: true, writesClosed: true });
    expect(events).toEqual([]);
  });
});

describe("ACP provider options, session models and resume", () => {
  const effortOption = {
    id: "effort",
    name: "Effort",
    type: "select",
    currentValue: "low",
    options: [
      { name: "Low", value: "low" },
      { name: "High", value: "high" },
    ],
  };

  const configRequests = (instance: ConnectorInstance) =>
    instance.requests
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => params);

  it("applies providerOptions instead of the deprecated settings", async () => {
    const { connection, events, agent } = await openExtensionSession({
      harness: { configOptions: [effortOption] },
      open: {
        config: {
          cwd: process.cwd(),
          env: {},
          mcpServers: {},
          persist: true,
          providerOptions: { effort: "high" },
          settings: { effort: "low" },
        },
      },
    });
    expect(configRequests(agent())).toEqual([
      expect.objectContaining({ configId: "effort", value: "high" }),
    ]);

    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "session-1",
      changes: { providerOptions: { effort: "low" }, settings: { effort: "high" } },
    });
    await waitForEvent(events, (event) => event.type === "request.completed");

    expect(configRequests(agent()).at(-1)).toMatchObject({ value: "low" });
  });

  const sessionModels = {
    currentModelId: "fast",
    availableModels: [
      { modelId: "fast", name: "Fast" },
      { modelId: "deep", name: "Deep", description: "Slower", _meta: { tier: 2 } },
    ],
  };

  const listsSessionModels: ConnectorHarnessOptions = {
    handleRequest(instance, request) {
      if (request.method === "session/new") {
        instance.respond(request, { sessionId: "connector-session", models: sessionModels });
        return true;
      }
      if (request.method !== "session/set_model") return false;
      instance.respond(request, {});
      return true;
    },
  };

  const modelRequests = (instance: ConnectorInstance) =>
    instance.requests
      .filter(({ method }) => method === "session/set_model")
      .map(({ params }) => params);

  it("offers models listed on session setup", async () => {
    const { connection, events } = await connectExtensionProvider({ harness: listsSessionModels });

    await connection.send({ type: "catalog", requestId: "catalog-1", cwd: process.cwd() });

    expect(await waitForEvent(events, (event) => event.type === "catalog")).toMatchObject({
      catalog: {
        defaultModel: "fast",
        models: [
          { id: "fast", label: "Fast" },
          { id: "deep", label: "Deep", description: "Slower", metadata: { tier: 2 } },
        ],
      },
    });
  });

  it("selects those models with session/set_model", async () => {
    const { connection, events, agent } = await openExtensionSession({
      harness: listsSessionModels,
      open: {
        config: {
          cwd: process.cwd(),
          env: {},
          mcpServers: {},
          persist: true,
          settings: {},
          model: "deep",
        },
      },
    });
    expect(modelRequests(agent())).toEqual([{ sessionId: "connector-session", modelId: "deep" }]);

    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "session-1",
      changes: { model: "fast" },
    });
    await waitForEvent(events, (event) => event.type === "request.completed");

    expect(modelRequests(agent()).at(-1)).toMatchObject({ modelId: "fast" });
    expect(events.findLast((event) => event.type === "session.config")).toMatchObject({
      config: { model: "fast" },
    });
  });

  it("offers no session import for an agent that cannot replay history", async () => {
    const { connection } = await openExtensionSession({
      harness: { capabilities: { sessionCapabilities: { resume: {}, list: {} } } },
      capabilities: [...EXTENSION_HOST_CAPABILITIES, "session.list"],
    });

    expect(connection.capabilities).toContain("session.persistence");
    expect(connection.capabilities).not.toContain("session.list");
  });

  it("restores a session with session/resume when the agent cannot load one", async () => {
    const { events, agent } = await openExtensionSession({
      harness: {
        capabilities: { sessionCapabilities: { resume: {} } },
        handleRequest(instance, request) {
          if (request.method !== "session/resume") return false;
          instance.respond(request, {});
          return true;
        },
      },
      open: {
        history: "replay",
        persistence: { version: 1, data: { sessionId: "saved-session" } },
      },
    });

    expect(agent().requests.map(({ method }) => method)).toEqual(["initialize", "session/resume"]);
    expect(agent().requests[1].params).toMatchObject({ sessionId: "saved-session" });
    expect(events.find((event) => event.type === "session.opened")).toMatchObject({
      capabilities: expect.arrayContaining(["session.persistence"]),
      persistence: { data: { sessionId: "saved-session" } },
    });
  });

  it.each([
    ["session/load", { loadSession: true }],
    ["session/resume", { sessionCapabilities: { resume: {} } }],
  ] as const)(
    "preserves sessionModels _meta on %s when configOptions also selects the model",
    async (method, capabilities) => {
      const { events } = await openExtensionSession({
        harness: {
          capabilities,
          handleRequest(instance, request) {
            if (request.method !== method) return false;
            instance.respond(request, {
              sessionId: "saved-session",
              models: {
                currentModelId: "fast",
                availableModels: [
                  { modelId: "fast", name: "Fast", _meta: { totalContextTokens: 256000 } },
                  { modelId: "deep", name: "Deep", _meta: { totalContextTokens: 576000 } },
                ],
              },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "fast",
                  options: [
                    { value: "fast", name: "Fast" },
                    { value: "deep", name: "Deep", _meta: { totalContextTokens: 128000 } },
                  ],
                },
              ],
            });
            return true;
          },
        },
        open: {
          history: "replay",
          persistence: { version: 1, data: { sessionId: "saved-session" } },
        },
      });

      const config = events.findLast((event) => event.type === "session.config");
      expect(config?.config.models).toEqual([
        { id: "fast", label: "Fast", metadata: { totalContextTokens: 256000 } },
        { id: "deep", label: "Deep", metadata: { totalContextTokens: 128000 } },
      ]);
    },
  );
});

describe("ACP transformer agent info, errors and turn results", () => {
  const agentInfo = { name: "vendor-agent", version: "1.2.3" };
  const namesItself: ConnectorHarnessOptions = {
    handleRequest(instance, request) {
      if (request.method !== "initialize") return false;
      instance.respond(request, { protocolVersion: PROTOCOL_VERSION, agentInfo });
      return true;
    },
  };

  it("passes agentInfo to sessionOpen and discover", async () => {
    const received: unknown[] = [];
    const { connection, events } = await openExtensionSession({
      harness: namesItself,
      transformers: [
        {
          sessionOpen(context) {
            received.push(context.agentInfo);
            return {};
          },
          discover(catalog, context) {
            received.push(context.agentInfo);
            return catalog;
          },
        },
      ],
    });

    await connection.send({ type: "catalog", requestId: "catalog-1", cwd: process.cwd() });
    await waitForEvent(events, (event) => event.type === "catalog");

    expect(received).toEqual([agentInfo, agentInfo]);
  });

  const relabels: AcpTransformer = {
    error: (error) => ({ ...error, message: `Vendor: ${error.message}` }),
  };

  it("rewrites turn failures", async () => {
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [relabels],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();
    agent().reject(heldPrompt(agent()), "quota exhausted");

    expect(await turnEnded(events, "acp:m-1")).toMatchObject({
      state: "failed",
      error: { message: "Vendor: quota exhausted" },
    });
  });

  it("gives the error transformer the agent's JSON-RPC code and data", async () => {
    const contexts: AcpErrorContext[] = [];
    const data = { reason: "quota", retryAfterSeconds: 30 };
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [
        relabels,
        {
          error(error, context) {
            contexts.push(context);
            return error;
          },
        },
      ],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();
    agent().reject(heldPrompt(agent()), "quota exhausted", { code: -32003, data });
    await turnEnded(events, "acp:m-1");

    expect(contexts[0]).toEqual({ code: -32003, data });
  });

  it("gives the error transformer no code or data for a failure the agent did not answer", async () => {
    const contexts: AcpErrorContext[] = [];
    const { connection, events } = await openExtensionSession({
      transformers: [
        {
          turnEnd: () => ({ state: "failed", error: { message: "executor failed" } }),
          error(error, context) {
            contexts.push(context);
            return error;
          },
        },
      ],
    });
    await sendPrompt(connection, "m-1");
    await turnEnded(events, "acp:m-1");

    expect(contexts[0]).toEqual({});
  });

  it("rewrites request failures", async () => {
    const { connection, events } = await connectExtensionProvider({
      harness: {
        handleRequest(instance, request) {
          if (request.method !== "session/new") return false;
          instance.reject(request, "not signed in");
          return true;
        },
      },
      transformers: [relabels],
    });

    await connection.send(openInput());

    expect(await waitForEvent(events, (event) => event.type === "request.failed")).toMatchObject({
      error: { message: "Vendor: not signed in" },
    });
  });

  it("gives turnEnd the prompt result metadata and publishes the usage it reports", async () => {
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [
        {
          turnEnd({ resultMeta, emit }) {
            const { tokens } = resultMeta as { tokens: number };
            emit?.({ type: "usage", usage: { inputTokens: tokens } });
            return null;
          },
        },
      ],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();
    agent().respond(heldPrompt(agent()), { stopReason: "end_turn", _meta: { tokens: 42 } });
    await turnEnded(events, "acp:m-1");

    expect(events.find((event) => event.type === "session.usage")).toMatchObject({
      turnId: "acp:m-1",
      usage: { inputTokens: 42 },
    });
  });

  const failsCancelled: AcpTransformer = {
    turnEnd: ({ stopReason }) =>
      stopReason === "cancelled" ? { state: "failed", error: { message: "Hook denied" } } : null,
  };

  it("lets turnEnd fail a reply the agent canceled on its own", async () => {
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [failsCancelled],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();
    agent().respond(heldPrompt(agent()), { stopReason: "cancelled" });

    expect(await turnEnded(events, "acp:m-1")).toMatchObject({
      state: "failed",
      error: { message: "Hook denied" },
    });
  });

  it("keeps the user's Stop canceled", async () => {
    const { connection, events, agent } = await openExtensionSession({
      harness: {
        ...holdPrompts,
        handleMessage(instance, message) {
          if (!("method" in message) || message.method !== "session/cancel") return false;
          instance.respond(heldPrompt(instance), { stopReason: "cancelled" });
          return true;
        },
      },
      transformers: [failsCancelled],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await connection.send({
      type: "session.interrupt",
      requestId: "stop-1",
      sessionId: "session-1",
    });

    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "canceled" });
  });

  it("skips turnEnd for a reply that arrives after the user stopped", async () => {
    const stopReasons: string[] = [];
    const failing: AcpTransformer = {
      turnEnd(context) {
        stopReasons.push(context.stopReason);
        return { state: "failed", error: { message: "Out of credits" } };
      },
    };
    const { connection, events } = await openExtensionSession({
      harness: {
        ...holdPrompts,
        handleMessage(instance, message) {
          if (!("method" in message) || message.method !== "session/cancel") return false;
          instance.respond(heldPrompt(instance), { stopReason: "end_turn" });
          return true;
        },
      },
      transformers: [failing],
    });
    await sendPrompt(connection, "m-1");
    await waitForEvent(events, (event) => event.type === "session.turn");

    await connection.send({
      type: "session.interrupt",
      requestId: "stop-1",
      sessionId: "session-1",
    });

    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "completed" });
    expect(stopReasons).toEqual([]);
  });

  it("invokes turnEnd when a replaced turn returns end_turn", async () => {
    const stopReasons: string[] = [];
    const failing: AcpTransformer = {
      turnEnd(context) {
        stopReasons.push(context.stopReason);
        return context.lastAssistantMessage === "Out of credits"
          ? { state: "failed", error: { message: "Out of credits" } }
          : null;
      },
    };
    const { connection, events, agent } = await openExtensionSession({
      harness: {
        ...holdPrompts,
        handleMessage(instance, message) {
          if (!("method" in message) || message.method !== "session/cancel") return false;
          notifySession(instance, textUpdate("Out of credits"));
          instance.respond(heldPrompt(instance), { stopReason: "end_turn" });
          return true;
        },
      },
      transformers: [failing],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await sendPrompt(connection, "m-2");

    expect(await turnEnded(events, "acp:m-1")).toMatchObject({
      state: "failed",
      error: { message: "Out of credits" },
    });
    expect(stopReasons).toEqual(["end_turn"]);
    await expect.poll(() => countRequests(agent(), "session/prompt")).toBe(2);
  });
});

describe("AcpTransformer.steer", () => {
  function steering(outcome: "steered" | "pass") {
    const received: Array<{ text: string; nativeSessionId: string }> = [];
    const transformer: AcpTransformer = {
      async steer(prompt, context) {
        if (prompt.input.type === "message" && prompt.input.content[0]?.type === "text") {
          received.push({
            text: prompt.input.content[0].text,
            nativeSessionId: context.nativeSessionId,
          });
        }
        return outcome;
      },
    };
    return { transformer, received };
  }

  function promptResult(events: ProviderEvent[], clientMessageId: string) {
    return waitForEvent(
      events,
      (event) =>
        event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
  }

  const promptCount = (instance: ConnectorInstance) => countRequests(instance, "session/prompt");

  it("accepts a steered follow-up into the running turn without another prompt", async () => {
    const hook = steering("steered");
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [hook.transformer],
    });
    expect(connection.capabilities).toContain("prompt.steer");
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await sendPrompt(connection, "m-2", "steer");

    expect(await promptResult(events, "m-2")).toMatchObject({
      result: { type: "steer", turnId: "acp:m-1" },
    });
    expect(hook.received).toEqual([{ text: "m-2", nativeSessionId: "connector-session" }]);
    expect(promptCount(agent())).toBe(1);
    agent().respond(heldPrompt(agent()), { stopReason: "end_turn" });
    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "completed" });
  });

  it("refuses the follow-up when every transformer passes", async () => {
    const hook = steering("pass");
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [hook.transformer],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await sendPrompt(connection, "m-2", "steer");

    expect(await promptResult(events, "m-2")).toMatchObject({ result: { type: "failed" } });
    expect(hook.received).toHaveLength(1);
    expect(promptCount(agent())).toBe(1);
    expect(events.some((event) => event.type === "timeline.item" && event.item.id === "m-2")).toBe(
      false,
    );
  });

  it("falls back to a second prompt when the adapter can steer that way", async () => {
    const hook = steering("pass");
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [hook.transformer],
      acpOptions: { deferTurnOnRunningTools: { steerPendingPrompt: true } },
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await sendPrompt(connection, "m-2", "steer");

    expect(await promptResult(events, "m-2")).toMatchObject({ result: { type: "steer" } });
    await expect.poll(() => promptCount(agent())).toBe(2);
    expect(hook.received).toHaveLength(1);
  });

  function deferredSteerTransformer() {
    let resolveSteer!: (outcome: "steered" | "pass") => void;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const resolved = new Promise<"steered" | "pass">((resolve) => {
      resolveSteer = resolve;
    });
    const transformer: AcpTransformer = {
      steer() {
        enteredResolve();
        return resolved;
      },
    };
    return {
      transformer,
      entered,
      resolved,
      resolve: (outcome: "steered" | "pass") => resolveSteer(outcome),
    };
  }

  async function expectLateSteerIgnored(
    events: ProviderEvent[],
    deferred: ReturnType<typeof deferredSteerTransformer>,
  ): Promise<void> {
    deferred.resolve("steered");
    await deferred.resolved;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const results = events.filter(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === "m-2",
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ result: { type: "failed" } });
    expect(events.some((event) => event.type === "timeline.item" && event.item.id === "m-2")).toBe(
      false,
    );
  }

  it("ignores a late steered reply when the turn ends while steer is pending", async () => {
    const deferred = deferredSteerTransformer();
    const { connection, events, agent } = await openExtensionSession({
      harness: holdPrompts,
      transformers: [deferred.transformer],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await sendPrompt(connection, "m-2", "steer");
    await deferred.entered;

    agent().respond(heldPrompt(agent()), { stopReason: "end_turn" });

    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "completed" });
    expect(await promptResult(events, "m-2")).toMatchObject({ result: { type: "failed" } });

    await expectLateSteerIgnored(events, deferred);
  });

  it("ignores a late steered reply when Stop fires while steer is pending", async () => {
    const deferred = deferredSteerTransformer();
    const { connection, events, agent } = await openExtensionSession({
      harness: {
        ...holdPrompts,
        handleMessage(instance, message) {
          if (!("method" in message) || message.method !== "session/cancel") return false;
          instance.respond(heldPrompt(instance), { stopReason: "cancelled" });
          return true;
        },
      },
      transformers: [deferred.transformer],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await sendPrompt(connection, "m-2", "steer");
    await deferred.entered;

    await connection.send({
      type: "session.interrupt",
      requestId: "stop-1",
      sessionId: "session-1",
    });

    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "canceled" });
    expect(await promptResult(events, "m-2")).toMatchObject({ result: { type: "failed" } });

    await expectLateSteerIgnored(events, deferred);
  });

  it("completes connection close while steer awaits a held native request", async () => {
    let heldSteerRequest: AcpRequestMessage | null = null;
    let steerRejected = false;
    const transformer: AcpTransformer = {
      async steer(_prompt, context) {
        try {
          await context.request("_vendor/steer", {});
          return "steered";
        } catch {
          steerRejected = true;
          return "steered";
        }
      },
    };
    const { connection, events, agent } = await openExtensionSession({
      harness: {
        handleRequest(instance, request) {
          if (request.method === "_vendor/steer") {
            heldSteerRequest = request;
            return true;
          }
          return holdPrompts.handleRequest?.(instance, request) ?? false;
        },
      },
      transformers: [transformer],
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await sendPrompt(connection, "m-2", "steer");
    await expect.poll(() => heldSteerRequest).not.toBeNull();

    await connection.close();

    expect(agent()).toMatchObject({ readsCanceled: true, writesClosed: true });
    expect(steerRejected).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === "m-2" &&
          event.result.type === "steer",
      ),
    ).toBe(false);
    expect(events.some((event) => event.type === "timeline.item" && event.item.id === "m-2")).toBe(
      false,
    );
  });
});

describe("ACP observer wire order", () => {
  it.each([1, 2, 5, 25])(
    "runs onToolCall before a later notification when %i calls share one write",
    async (count) => {
      const executable = await fakeAcp(`
const readline = require("node:readline");
const frame = (message) => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n";
const send = (message) => process.stdout.write(frame(message));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: message.params.protocolVersion } });
  } else if (message.method === "session/new") {
    send({ id: message.id, result: { sessionId: "native-order" } });
  } else if (message.method === "session/prompt") {
    let burst = "";
    for (let index = 0; index < ${count}; index += 1) {
      burst += frame({ method: "session/update", params: { sessionId: "native-order", update: { sessionUpdate: "tool_call", toolCallId: "call-" + index, title: "spawn" } } });
      burst += frame({ method: "session/update", params: { sessionId: "native-order", update: { sessionUpdate: "tool_call_update", toolCallId: "call-" + index, status: "completed" } } });
      burst += frame({ method: "_vendor/after", params: { sessionId: "native-order", index } });
    }
    process.stdout.write(burst + frame({ id: message.id, result: { stopReason: "end_turn" } }));
  }
});
`);
      const seen: string[] = [];
      const transformer: AcpTransformer = {
        createSessionObserver: () => ({
          onToolCall: (call) => {
            seen.push(`tool:${call.id}`);
          },
          onNotification: ({ method, params }) => {
            if (method === "_vendor/after") {
              seen.push(`notification:${(params as { index: number }).index}`);
            }
          },
        }),
      };
      const { connection, events } = await connect(
        executable,
        ["prompt.message", "session.subsession"],
        [transformer],
      );
      try {
        await connection.send(openInput());
        await waitForEvent(events, (event) => event.type === "session.ready");
        await sendPrompt(connection, "m-1");
        await waitForEvent(
          events,
          (event) => event.type === "session.turn" && event.state === "completed",
        );
        const expected = Array.from({ length: count }, (_, index) => [
          `tool:call-${index}`,
          `tool:call-${index}`,
          `notification:${index}`,
        ]).flat();
        expect(seen).toEqual(expected);
      } finally {
        await connection.close();
      }
    },
  );

  it("preserves FIFO wire order, vendor fields, and zero console.error for interleaved unknown and foreign session/update variants", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => errorSpy.mockRestore());

    const recorded: string[] = [];
    const { connection, events } = await openExtensionSession({
      capabilities: ["prompt.message", "session.subsession"],
      harness: {
        handleRequest(instance, request) {
          if (request.method !== "session/prompt") return false;
          const frames = [
            {
              method: "session/update",
              params: {
                sessionId: "connector-session",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "before" },
                  vendorId: "parent-v1",
                },
              },
            },
            {
              method: "session/update",
              params: {
                sessionId: "connector-session",
                update: { sessionUpdate: "subagent_spawned", subagent_id: "child-1" },
              },
            },
            {
              method: "session/update",
              params: {
                sessionId: "connector-session",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "call-1",
                  title: "spawn",
                  status: "in_progress",
                },
              },
            },
            {
              method: "session/update",
              params: {
                sessionId: "connector-session",
                update: {
                  sessionUpdate: "subagent_finished",
                  subagent_id: "child-1",
                  status: "completed",
                },
              },
            },
            {
              method: "_x.ai/custom",
              params: { sessionId: "connector-session", seq: 5 },
            },
            {
              method: "session/update",
              params: {
                sessionId: "connector-session",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "after" },
                },
              },
            },
            {
              method: "session/update",
              params: {
                sessionId: "child-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "child-text" },
                  vendorId: "child-v1",
                },
              },
            },
          ];
          for (const frame of frames) instance.notify(frame.method, frame.params);
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        },
      },
      transformers: [
        {
          createSessionObserver: () => ({
            onToolCall(call) {
              recorded.push(`toolCall:${call.id}:${call.status}`);
            },
            onNotification({ method, params }) {
              const p = params as {
                sessionId?: string;
                seq?: number;
                update?: {
                  sessionUpdate?: string;
                  subagent_id?: string;
                  toolCallId?: string;
                  vendorId?: string;
                  content?: { text?: string };
                };
              };
              const detail =
                p.update?.content?.text ?? p.update?.subagent_id ?? p.update?.toolCallId ?? p.seq;
              const tag = p.update?.sessionUpdate ?? "";
              const vendor = p.update?.vendorId ? `@${p.update.vendorId}` : "";
              recorded.push(
                `notify:${method}:${p.sessionId}${tag ? `:${tag}` : ""}:${String(detail)}${vendor}`,
              );
            },
          }),
        },
      ],
    });
    await sendPrompt(connection, "msg-1");
    await waitForEvent(
      events,
      (event) => event.type === "session.turn" && event.state === "completed",
    );

    expect(recorded).toEqual([
      "notify:session/update:connector-session:agent_message_chunk:before@parent-v1",
      "notify:session/update:connector-session:subagent_spawned:child-1",
      "toolCall:call-1:in_progress",
      "notify:session/update:connector-session:tool_call:call-1",
      "notify:session/update:connector-session:subagent_finished:child-1",
      "notify:_x.ai/custom:connector-session:5",
      "notify:session/update:connector-session:agent_message_chunk:after",
      "notify:session/update:child-1:agent_message_chunk:child-text@child-v1",
    ]);
    const parentText = events
      .flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "assistant_message"
          ? [event.item.text]
          : [],
      )
      .join("");
    expect(parentText).not.toContain("child-text");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("still validates malformed known session/update variants", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => errorSpy.mockRestore());

    const seen: string[] = [];
    const { connection, events } = await openExtensionSession({
      capabilities: ["prompt.message", "session.subsession"],
      harness: {
        handleRequest(instance, request) {
          if (request.method !== "session/prompt") return false;
          // Missing required `content` on a known variant.
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: { sessionUpdate: "agent_message_chunk" },
          });
          instance.notify("session/update", {
            sessionId: "connector-session",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "recovered" },
            },
          });
          instance.respond(request, { stopReason: "end_turn" });
          return true;
        },
      },
      transformers: [
        {
          createSessionObserver: () => ({
            onNotification({ params }) {
              const p = params as {
                update?: { sessionUpdate?: string; content?: { text?: string } };
              };
              seen.push(`${p.update?.sessionUpdate}:${p.update?.content?.text ?? "missing"}`);
            },
          }),
        },
      ],
    });
    await sendPrompt(connection, "msg-1");
    await waitForEvent(
      events,
      (event) => event.type === "session.turn" && event.state === "completed",
    );

    expect(errorSpy).toHaveBeenCalled();
    expect(seen).toEqual(["agent_message_chunk:recovered"]);
  });

  it("keeps post-response tool calls, bypassed updates, and vendor notifications in FIFO order without blocking vendor requests during config", async () => {
    const observed: string[] = [];
    let pingReply: unknown;
    const { connection } = await openExtensionSession({
      capabilities: [
        "prompt.message",
        "session.configure",
        "session.persistence",
        "session.subsession",
      ],
      acpOptions: {
        loadReplayQuietPeriodMs: 100,
        loadReplayEndsAtResponse: (agentInfo) => agentInfo?.version === "2.0.0",
      },
      open: {
        history: "replay",
        persistence: { version: 1, data: { sessionId: "connector-session" } },
        config: {
          cwd: process.cwd(),
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
          model: "b",
        },
      },
      harness: {
        handleRequest(instance, request) {
          const configOptions = [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "a",
              options: [
                { name: "A", value: "a" },
                { name: "B", value: "b" },
              ],
            },
          ];
          if (request.method === "initialize") {
            instance.respond(request, {
              protocolVersion: PROTOCOL_VERSION,
              agentInfo: { name: "Test ACP", version: "2.0.0" },
              agentCapabilities: { loadSession: true },
            });
            return true;
          }
          if (request.method === "session/load") {
            instance.respond(request, { configOptions });
            return true;
          }
          if (request.method === "session/set_config_option") {
            // Send all three post-response notification paths while observerBacklog is still active,
            // then wait for a vendor request before answering config so any lane deadlock fails.
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-restore",
                title: "restore",
                status: "in_progress",
              },
            });
            instance.notify("session/update", {
              sessionId: "connector-session",
              update: { sessionUpdate: "subagent_finished", subagent_id: "child-1" },
            });
            instance.notify("_x.ai/custom", {
              sessionId: "connector-session",
              seq: 3,
            });
            void instance.request("_x.ai/ping", {}).then((reply) => {
              pingReply = reply;
              instance.respond(request, {
                configOptions: [{ ...configOptions[0]!, currentValue: "b" }],
              });
              return undefined;
            });
            return true;
          }
          return false;
        },
      },
      transformers: [
        {
          async request(request) {
            if (request.method !== "_x.ai/ping") return { handled: false };
            return { handled: true, result: { ok: true } };
          },
          createSessionObserver: () => ({
            onToolCall(call) {
              observed.push(`toolCall:${call.id}:${call.status}`);
            },
            onNotification({ method, params }) {
              const p = params as {
                seq?: number;
                update?: { sessionUpdate?: string; toolCallId?: string; subagent_id?: string };
              };
              const detail = p.update?.toolCallId ?? p.update?.subagent_id ?? p.seq;
              const tag = p.update?.sessionUpdate ?? "";
              observed.push(`notify:${method}${tag ? `:${tag}` : ""}:${String(detail)}`);
            },
          }),
        },
      ],
    });
    await vi.waitFor(() => expect(observed).toHaveLength(4));
    await connection.close();
    expect(pingReply).toEqual({ ok: true });
    expect(observed).toEqual([
      "toolCall:call-restore:in_progress",
      "notify:session/update:tool_call:call-restore",
      "notify:session/update:subagent_finished:child-1",
      "notify:_x.ai/custom:3",
    ]);
  });
});

describe("ACP tool call presenter for session observers", () => {
  const updates = [
    {
      sessionUpdate: "tool_call",
      toolCallId: "call-mcp",
      name: "mcp_test_mcp_echo_ping",
      title: "Run echo_ping",
      kind: "other",
      rawInput: { message: "hello" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "call-mcp", status: "completed" },
    {
      sessionUpdate: "tool_call",
      toolCallId: "call-shell",
      title: "ls",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "ls" },
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-shell",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "denied" } }],
    },
    // A row first, then a replacement once it finishes.
    { sessionUpdate: "tool_call", toolCallId: "call-plan", title: "plan", status: "pending" },
    { sessionUpdate: "tool_call_update", toolCallId: "call-plan", status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: "call-hidden", title: "hidden" },
    { sessionUpdate: "tool_call_update", toolCallId: "call-hidden", status: "completed" },
  ] as const;

  it("presents another session's calls as it presents the parent's", async () => {
    const harness = connectorHarness();
    const childRows: unknown[] = [];
    const rewritten = new Set<string>();
    const ignored: unknown[] = [];
    const transformer: AcpTransformer = {
      toolCall: (call, context) => {
        rewritten.add(`${context.sessionId}:${call.id}`);
        return { ...call, title: `Shown ${call.title}` };
      },
      toolCallTimeline: (call) =>
        call.id === "call-plan" && call.status === "completed"
          ? { items: [{ type: "assistant_message", id: "plan", text: "The plan" }] }
          : undefined,
      createSessionObserver: (context) => {
        const presenter = context.toolCallPresenter("child-session");
        return {
          onNotification: ({ params }) => {
            const { sessionId, update } = params as { sessionId: string; update: JsonValue };
            if (sessionId !== "child-session") return;
            const presented = presenter.present(update);
            if (presented) childRows.push(...presented.items);
            else ignored.push(update);
          },
        };
      },
    };
    const registration = runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
      transformers: [transformer],
      acpOptions: { includeToolCall: (call) => call.id !== "call-hidden" },
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "mcp.stdio", "session.subsession"],
    });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const input = openInput();
    await connection.send({
      ...input,
      config: { ...input.config, mcpServers: { test_mcp: { type: "stdio", command: "echo" } } },
    });
    await waitForEvent(events, (event) => event.type === "session.ready");
    const agent = harness.instances[1]!;
    const chunk = {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hello" },
    };
    // The same call IDs in both sessions, so shared state would show.
    for (const sessionId of ["connector-session", "child-session"]) {
      for (const update of updates) agent.notify("session/update", { sessionId, update });
    }
    agent.notify("session/update", { sessionId: "child-session", update: chunk });

    await expect.poll(() => ignored, { timeout: 3_000 }).toEqual([chunk]);
    const parentRows = events.flatMap((event) =>
      event.type === "timeline.item" ? [event.item] : [],
    );
    expect(childRows).toEqual(parentRows);
    expect(childRows).toHaveLength(7);
    expect(childRows[1]).toMatchObject({ mcp: { server: "test_mcp", tool: "echo_ping" } });
    expect(rewritten).toContain("child-session:call-shell");
  });

  it("keeps each presenter's calls apart", async () => {
    const harness = connectorHarness();
    const settled: unknown[] = [];
    const transformer: AcpTransformer = {
      createSessionObserver: (context) => {
        const children = ["one", "two"].map((name) => ({
          name,
          presenter: context.toolCallPresenter(name),
        }));
        for (const { name, presenter } of children) {
          presenter.present({
            sessionUpdate: "tool_call",
            toolCallId: "call",
            title: name,
            rawInput: { command: name },
          });
        }
        for (const { presenter } of children) {
          const done = presenter.present({
            sessionUpdate: "tool_call_update",
            toolCallId: "call",
            status: "completed",
          });
          settled.push(done?.call);
        }
        return {};
      },
    };
    const registration = runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
      transformers: [transformer],
    });
    const connection = await registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    expect(settled).toMatchObject([
      { title: "one", input: { command: "one" } },
      { title: "two", input: { command: "two" } },
    ]);
  });
});

describe("ACP permission ownership, auto-accept, elicitations, and post-prompt updates", () => {
  it("isolates parent and child permissions with the same toolCallId and preserves child permissions on parent turn end/cancel", async () => {
    let promptRequest: AcpRequestMessage | null = null;
    const harness = connectorHarness({
      handleRequest(_runtime, request) {
        if (request.method === "session/prompt") {
          promptRequest = request;
          return true;
        }
        return false;
      },
    });
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "parent-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "go" }] },
      },
    });
    await expect.poll(() => promptRequest).not.toBeNull();
    const agent = harness.instances[1]!;

    const parentOutcome = agent.request("session/request_permission", {
      sessionId: "connector-session",
      toolCall: { toolCallId: "call_001", title: "Parent call", status: "pending" },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    const childOutcome = agent.request("session/request_permission", {
      sessionId: "child-session",
      toolCall: { toolCallId: "call_001", title: "Child call", status: "pending" },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    const permissionEvents = () =>
      events.filter(
        (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
          event.type === "session.permission",
      );
    await expect.poll(() => permissionEvents().length).toBe(2);
    const parentEvent = permissionEvents().find((event) => event.request.title === "Parent call")!;
    const childEvent = permissionEvents().find((event) => event.request.title === "Child call")!;
    expect(parentEvent.request.id).not.toBe(childEvent.request.id);
    expect(parentEvent.turnId).toBe("acp:parent-turn");
    expect(childEvent.turnId).toBeNull();

    // Parent tool completion does not drop child permission sharing the same toolCallId.
    agent.notify("session/update", {
      sessionId: "connector-session",
      update: { sessionUpdate: "tool_call_update", toolCallId: "call_001", status: "completed" },
    });
    await expect(parentOutcome).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === childEvent.request.id,
      ),
    ).toBe(false);

    // Parent prompt completes; child permission stays open.
    agent.respond(promptRequest!, { stopReason: "end_turn" });
    await waitForEvent(
      events,
      (event) => event.type === "session.turn" && event.state === "completed",
    );
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === childEvent.request.id,
      ),
    ).toBe(false);

    // Post-prompt parent interrupt does not cancel child permission either.
    await connection.send({
      type: "session.interrupt",
      requestId: "stop-post-prompt",
      sessionId: "session-1",
    });
    await waitForEvent(
      events,
      (event) => event.type === "request.completed" && event.requestId === "stop-post-prompt",
    );
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === childEvent.request.id,
      ),
    ).toBe(false);

    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: childEvent.request.id,
      response: { behavior: "allow" },
    });
    await expect(childOutcome).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
  });

  it("drops only a child permission when its child tool completes while the parent permission stays open", async () => {
    const harness = connectorHarness();
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    const agent = harness.instances[1]!;

    const parentOutcome = agent.request("session/request_permission", {
      sessionId: "connector-session",
      toolCall: { toolCallId: "shared-call", title: "Parent shared", status: "pending" },
      options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
    });
    const childOutcome = agent.request("session/request_permission", {
      sessionId: "child-session",
      toolCall: { toolCallId: "shared-call", title: "Child shared", status: "pending" },
      options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
    });
    const parentEvent = await waitForEvent(
      events,
      (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
        event.type === "session.permission" && event.request.title === "Parent shared",
    );
    const childEvent = await waitForEvent(
      events,
      (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
        event.type === "session.permission" && event.request.title === "Child shared",
    );

    agent.notify("session/update", {
      sessionId: "child-session",
      update: { sessionUpdate: "tool_call_update", toolCallId: "shared-call", status: "completed" },
    });
    await expect(childOutcome).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    await waitForEvent(
      events,
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === childEvent.request.id,
    );
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === parentEvent.request.id,
      ),
    ).toBe(false);

    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: parentEvent.request.id,
      response: { behavior: "allow" },
    });
    await expect(parentOutcome).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
  });

  it("completes a deferred parent turn when its root tool ends while a child form stays open", async () => {
    let promptRequest: AcpRequestMessage | null = null;
    const harness = connectorHarness({
      handleRequest(_runtime, request) {
        if (request.method === "session/prompt") {
          promptRequest = request;
          return true;
        }
        return false;
      },
    });
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
      acpOptions: {
        deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 1_000 },
      },
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "deferred-parent",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "spawn child" }] },
      },
    });
    await expect.poll(() => promptRequest).not.toBeNull();
    const agent = harness.instances[1]!;

    agent.notify("session/update", {
      sessionId: "connector-session",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "root-bg-tool",
        title: "Background work",
        status: "in_progress",
      },
    });
    agent.respond(promptRequest!, { stopReason: "end_turn" });

    const childForm = agent.request("elicitation/create", {
      sessionId: "child-session",
      mode: "form",
      message: "Child form",
      requestedSchema: {
        type: "object",
        properties: {
          choice: {
            type: "string",
            title: "Pick",
            oneOf: [{ const: "a", title: "Alpha" }],
          },
        },
      },
    });
    const childFormEvent = await waitForEvent(
      events,
      (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
        event.type === "session.permission",
    );
    expect(childFormEvent.turnId).toBeNull();

    agent.notify("session/update", {
      sessionId: "connector-session",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "root-bg-tool",
        status: "completed",
      },
    });
    await waitForEvent(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.turnId === "acp:deferred-parent" &&
        event.state === "completed",
    );

    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: childFormEvent.request.id,
      response: { behavior: "deny" },
    });
    await expect(childForm).resolves.toEqual({ action: "decline" });
  });

  it("auto-accepts non-root permissions when autoAcceptMode is active", async () => {
    const harness = connectorHarness({
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
      ],
    });
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
      acpOptions: {
        autoAcceptMode: {
          mode: { id: "full-access", label: "Full access", isUnattended: true },
          nativeMode: "ask",
          default: true,
        },
      },
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    const childOutcome = await harness.instances[1]!.request("session/request_permission", {
      sessionId: "child-session",
      toolCall: { toolCallId: "child-auto", title: "Child tool", status: "pending" },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    expect(childOutcome).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    expect(events.some((event) => event.type === "session.permission")).toBe(false);
  });

  it("allows child and post-prompt elicitations after a completed prompt and cancels on $/cancel_request", async () => {
    let promptRequest: AcpRequestMessage | null = null;
    const harness = connectorHarness({
      handleRequest(_runtime, request) {
        if (request.method === "session/prompt") {
          promptRequest = request;
          return true;
        }
        return false;
      },
    });
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    const agent = harness.instances[1]!;

    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "turn-done",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "first" }] },
      },
    });
    await expect.poll(() => promptRequest).not.toBeNull();
    agent.respond(promptRequest!, { stopReason: "end_turn" });
    await waitForEvent(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.turnId === "acp:turn-done" &&
        event.state === "completed",
    );

    const schema = {
      type: "object",
      properties: {
        choice: {
          type: "string",
          title: "Pick",
          oneOf: [
            { const: "a", title: "Alpha" },
            { const: "b", title: "Beta" },
          ],
        },
      },
    };

    // Post-prompt root elicitation
    const rootRequest = agent.request("elicitation/create", {
      sessionId: "connector-session",
      mode: "form",
      message: "Post-prompt question",
      requestedSchema: schema,
    });
    const rootEvent = await waitForEvent(
      events,
      (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
        event.type === "session.permission",
    );
    expect(rootEvent.turnId).toBeUndefined();
    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: rootEvent.request.id,
      response: { behavior: "deny" },
    });
    await expect(rootRequest).resolves.toEqual({ action: "decline" });

    // Child elicitation cancelled by $/cancel_request using the captured outgoing request id.
    const childOutcome = agent.request("elicitation/create", {
      sessionId: "child-session",
      mode: "form",
      message: "Child question",
      requestedSchema: schema,
    });
    const childRequestId = agent.lastRequestId;
    expect(childRequestId).not.toBeNull();
    const childEvent = await waitForEvent(
      events,
      (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
        event.type === "session.permission" && event.request.id !== rootEvent.request.id,
    );
    expect(childEvent.turnId).toBeNull();
    agent.notify("$/cancel_request", { requestId: childRequestId });
    await expect(childOutcome).resolves.toEqual({ action: "cancel" });
    await waitForEvent(
      events,
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === childEvent.request.id,
    );
  });

  it("delivers post-prompt parent agent_message_chunk and usage_update after a completed prompt", async () => {
    let promptRequest: AcpRequestMessage | null = null;
    const harness = connectorHarness({
      handleRequest(_runtime, request) {
        if (request.method === "session/prompt") {
          promptRequest = request;
          return true;
        }
        return false;
      },
    });
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");

    const agent = harness.instances[1]!;
    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "turn-complete",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "first" }] },
      },
    });
    await expect.poll(() => promptRequest).not.toBeNull();
    agent.respond(promptRequest!, { stopReason: "end_turn" });
    await waitForEvent(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.turnId === "acp:turn-complete" &&
        event.state === "completed",
    );

    agent.notify("session/update", {
      sessionId: "connector-session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "post-prompt plugin text" },
      },
    });
    agent.notify("session/update", {
      sessionId: "connector-session",
      update: {
        sessionUpdate: "usage_update",
        used: 345,
        size: 5000,
      },
    });

    await expect(
      waitForEvent(
        events,
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "post-prompt plugin text",
      ),
    ).resolves.toBeDefined();
    await expect(
      waitForEvent(
        events,
        (event) =>
          event.type === "session.usage" &&
          event.usage.contextWindowUsedTokens === 345 &&
          event.usage.contextWindowMaxTokens === 5000,
      ),
    ).resolves.toBeDefined();
  });

  it("declines form elicitations during session/load before session.ready", async () => {
    let duringLoadResult: unknown;
    const harness = connectorHarness({
      capabilities: { loadSession: true },
      handleRequest(runtime, request) {
        if (request.method !== "session/load") return false;
        void runtime
          .request("elicitation/create", {
            sessionId: "connector-session",
            mode: "form",
            message: "Early form",
            requestedSchema: {
              type: "object",
              properties: {
                choice: { type: "string", title: "Pick", oneOf: [{ const: "a", title: "Alpha" }] },
              },
            },
          })
          .then((result) => {
            duringLoadResult = result;
            runtime.respond(request, {});
            return undefined;
          });
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence"],
    });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      ...openInput(),
      requestId: "open-load",
      persistence: { version: 1, data: { sessionId: "connector-session" } },
      history: "skip",
    });
    await waitForEvent(events, (event) => event.type === "session.ready");
    expect(duringLoadResult).toEqual({ action: "decline" });
    expect(events.some((event) => event.type === "session.permission")).toBe(false);
  });

  it("emits session.permission_resolved for a pending child permission on unexpected transport EOF", async () => {
    const harness = connectorHarness();
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message", "permission"] });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    const agent = harness.instances[1]!;

    void agent.request("session/request_permission", {
      sessionId: "child-session",
      toolCall: { toolCallId: "child-eof", title: "Child EOF", status: "pending" },
      options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
    });
    const childEvent = await waitForEvent(
      events,
      (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
        event.type === "session.permission",
    );

    agent.closeFromAgent();
    await waitForEvent(
      events,
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === childEvent.request.id,
    );
  });

  it("extracts ContentBlock::Image and raster BlobResourceContents, skips SVG, and preserves FIFO order", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngBase64 = Buffer.from(pngBytes).toString("base64");
    const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04]);
    const webpBase64 = Buffer.from(webpBytes).toString("base64");
    const savedInputs: SavePluginImageInput[] = [];
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    let saveCount = 0;

    const attachments: PluginAttachments = {
      async saveImage(input) {
        savedInputs.push({ data: new Uint8Array(input.data), mimeType: input.mimeType });
        saveCount += 1;
        if (saveCount === 1) {
          await firstSaveGate;
        }
        return {
          path: `/tmp/paseo-attachments/img-${saveCount}.${input.mimeType === "image/webp" ? "webp" : "png"}`,
          mimeType: input.mimeType,
        };
      },
    };

    const harness = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-img-1",
            title: "Screenshot",
            kind: "execute",
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "image", data: pngBase64, mimeType: "image/png" },
              },
              {
                type: "content",
                content: {
                  type: "resource",
                  resource: { uri: "file:///tmp/frame.webp", blob: webpBase64 },
                },
              },
              {
                type: "content",
                content: {
                  type: "image",
                  data: Buffer.from("<svg/>").toString("base64"),
                  mimeType: "image/svg+xml",
                },
              },
              {
                type: "content",
                content: {
                  type: "resource",
                  resource: {
                    uri: "file:///tmp/logo.svg",
                    blob: Buffer.from("<svg/>").toString("base64"),
                    mimeType: "image/svg+xml",
                  },
                },
              },
            ],
          },
        });
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Captured both images." },
          },
        });
        queueMicrotask(releaseFirstSave);
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message"], attachments });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "img-fifo-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "capture" }] },
      },
    });
    await waitForEvent(
      events,
      (event) => event.type === "session.turn" && event.state === "completed",
    );

    expect(savedInputs).toHaveLength(2);
    expect(Array.from(savedInputs[0]!.data)).toEqual(Array.from(pngBytes));
    expect(savedInputs[0]!.mimeType).toBe("image/png");
    expect(Array.from(savedInputs[1]!.data)).toEqual(Array.from(webpBytes));
    expect(savedInputs[1]!.mimeType).toBe("image/webp");

    const timelineEvents = events.filter(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item",
    );
    const toolIndex = timelineEvents.findIndex(
      (event) => event.item.type === "tool_call" && event.item.callId === "call-img-1",
    );
    const assistantIndex = timelineEvents.findIndex(
      (event) => event.item.type === "assistant_message",
    );
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(assistantIndex).toBeGreaterThan(toolIndex);
    expect(timelineEvents[toolIndex]?.item).toMatchObject({
      type: "tool_call",
      callId: "call-img-1",
      status: "completed",
      images: [
        { source: "/tmp/paseo-attachments/img-1.png", mimeType: "image/png" },
        { source: "/tmp/paseo-attachments/img-2.webp", mimeType: "image/webp" },
      ],
    });
  });

  it("deduplicates unchanged image updates and emits images: [] when updated content clears previous images", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    const pngBase64 = Buffer.from(pngBytes).toString("base64");
    const savedInputs: SavePluginImageInput[] = [];
    const attachments: PluginAttachments = {
      async saveImage(input) {
        savedInputs.push({ data: new Uint8Array(input.data), mimeType: input.mimeType });
        return {
          path: "/tmp/paseo-attachments/dedup.png",
          mimeType: input.mimeType,
        };
      },
    };
    const harness = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        const imageContent = [
          {
            type: "content",
            content: { type: "image", data: pngBase64, mimeType: "image/png" },
          },
        ];
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-dedup",
            title: "Capture",
            status: "in_progress",
            content: imageContent,
          },
        });
        // Identical unchanged update: must neither re-save nor re-emit.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-dedup",
            status: "in_progress",
            content: imageContent,
          },
        });
        // Status change with unchanged content: reuses saved image without re-saving.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-dedup",
            status: "completed",
            content: imageContent,
          },
        });
        // Repeated identical completed update: must neither re-save nor re-emit.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-dedup",
            status: "completed",
          },
        });
        // Subsequent replacement with text-only content must emit explicit images: [] to clear.
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-dedup",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "cleared" } }],
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    const connection = await runAcpProvider({
      id: "sdk-acp",
      label: "SDK ACP",
      connector: harness.connector,
    }).connect({ versions: [1], capabilities: ["prompt.message"], attachments });
    onTestFinished(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(openInput());
    await waitForEvent(events, (event) => event.type === "session.ready");
    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "img-dedup-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "capture" }] },
      },
    });
    await waitForEvent(
      events,
      (event) => event.type === "session.turn" && event.state === "completed",
    );

    expect(savedInputs).toHaveLength(1);
    expect(Array.from(savedInputs[0]!.data)).toEqual(Array.from(pngBytes));
    expect(savedInputs[0]!.mimeType).toBe("image/png");
    const toolRows = events.filter(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.callId === "call-dedup",
    );
    expect(toolRows).toHaveLength(3);
    expect(toolRows[0]?.item).toMatchObject({
      status: "running",
      images: [{ source: "/tmp/paseo-attachments/dedup.png", mimeType: "image/png" }],
    });
    expect(toolRows[1]?.item).toMatchObject({
      status: "completed",
      images: [{ source: "/tmp/paseo-attachments/dedup.png", mimeType: "image/png" }],
    });
    expect(toolRows[2]?.item).toMatchObject({
      status: "completed",
      images: [],
    });
  });

  it("recovers cleanly when saveImage fails without failing the tool call or dropping sibling images", async () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]).toString("base64");
    const webpBase64 = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x02]).toString("base64");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let calls = 0;
    const attachments: PluginAttachments = {
      async saveImage(input) {
        calls += 1;
        if (calls === 1) {
          throw new Error("disk full");
        }
        return { path: "/tmp/paseo-attachments/second.webp", mimeType: input.mimeType };
      },
    };
    const harness = connectorHarness({
      handleRequest(instance, request) {
        if (request.method !== "session/prompt") return false;
        instance.notify("session/update", {
          sessionId: "connector-session",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-recover",
            title: "Capture",
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "image", data: pngBase64, mimeType: "image/png" },
              },
              {
                type: "content",
                content: { type: "image", data: webpBase64, mimeType: "image/webp" },
              },
            ],
          },
        });
        instance.respond(request, { stopReason: "end_turn" });
        return true;
      },
    });
    try {
      const connection = await runAcpProvider({
        id: "sdk-acp",
        label: "SDK ACP",
        connector: harness.connector,
      }).connect({ versions: [1], capabilities: ["prompt.message"], attachments });
      onTestFinished(() => connection.close());
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      await connection.send(openInput());
      await waitForEvent(events, (event) => event.type === "session.ready");
      await connection.send({
        type: "session.prompt",
        sessionId: "session-1",
        prompt: {
          clientMessageId: "img-recover-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "capture" }] },
        },
      });
      await waitForEvent(
        events,
        (event) => event.type === "session.turn" && event.state === "completed",
      );

      const toolRow = events.find(
        (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.callId === "call-recover",
      );
      expect(toolRow?.item).toMatchObject({
        type: "tool_call",
        callId: "call-recover",
        status: "completed",
        error: null,
        images: [{ source: "/tmp/paseo-attachments/second.webp", mimeType: "image/webp" }],
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("ACP session.can_stop_runtime", () => {
  const backgroundJobRow: AcpTransformer = {
    notification(notification) {
      if (notification.method !== "vendor/tool") return null;
      const { status } = notification.params as { status: "running" | "completed" };
      return {
        type: "timeline",
        item: {
          type: "tool_call",
          id: "vendor-tool-1",
          callId: "vendor-tool-1",
          name: "background_job",
          status,
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      };
    },
  };

  const itemArrived = (events: ProviderEvent[], id: string, status: string) =>
    waitForEvent(
      events,
      (event) =>
        event.type === "timeline.item" &&
        event.item.id === id &&
        "status" in event.item &&
        event.item.status === status,
    );

  it("offers the capability and allows stopping an idle session", async () => {
    const { connection, events, canStop } = await openProbedSession();

    expect(connection.capabilities).toContain("session.can_stop_runtime");
    expect(events.find((event) => event.type === "session.opened")).toMatchObject({
      capabilities: expect.arrayContaining(["session.can_stop_runtime"]),
    });
    await expect(canStop()).resolves.toBe(true);
  });

  it("refuses while a prompt is running", async () => {
    const { connection, events, agent, canStop } = await openProbedSession({
      harness: holdPrompts,
    });
    await sendPrompt(connection, "turn-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await expect(canStop()).resolves.toBe(false);

    agent().respond(heldPrompt(agent()), { stopReason: "end_turn" });
    await turnEnded(events, "acp:turn-1");
    await expect(canStop()).resolves.toBe(true);
  });

  it.each([
    {
      name: "a tool permission",
      method: "session/request_permission",
      params: {
        sessionId: "connector-session",
        toolCall: { toolCallId: "tool-1", title: "Edit file", status: "pending" },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
      },
    },
    {
      name: "an elicitation",
      method: "elicitation/create",
      params: {
        sessionId: "connector-session",
        message: "Continue?",
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { answer: { type: "string", title: "Answer" } },
        },
      },
    },
  ])("refuses while $name is waiting for the user", async ({ method, params }) => {
    const { connection, events, agent, canStop } = await openProbedSession();
    const answered = agent().request(method, params);
    await expect.poll(() => permissionRequests(events)).toHaveLength(1);

    await expect(canStop()).resolves.toBe(false);

    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: permissionRequests(events)[0]!.id,
      response: { behavior: "deny" },
    });
    await answered;
    await expect(canStop()).resolves.toBe(true);
  });

  it("answers while a replacement prompt is still waiting for the running one to stop", async () => {
    const { connection, events, agent, canStop } = await openProbedSession({
      harness: holdPrompts,
    });
    await sendPrompt(connection, "turn-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();
    // The agent never answers session/cancel here, so this prompt stays queued behind the first.
    await sendPrompt(connection, "turn-2");

    await expect(canStop()).resolves.toBe(false);
    expect(events.filter((event) => event.type === "session.turn")).toMatchObject([
      { turnId: "acp:turn-1", state: "started" },
    ]);

    agent().respond(heldPrompt(agent()), { stopReason: "cancelled" });
    await waitForEvent(
      events,
      (event) => event.type === "session.turn" && event.turnId === "acp:turn-2",
    );
  });

  it("answers while a configuration change is being applied", async () => {
    const changeRequested = Promise.withResolvers<() => void>();
    const configOptions = [
      {
        id: "verbosity",
        name: "Verbosity",
        type: "select",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    const { connection, events, canStop } = await openProbedSession({
      harness: {
        configOptions,
        handleRequest(instance, request) {
          if (request.method !== "session/set_config_option") return false;
          changeRequested.resolve(() => instance.respond(request, { configOptions }));
          return true;
        },
      },
    });
    await connection.send({
      type: "session.configure",
      requestId: "configure",
      sessionId: "session-1",
      changes: { settings: { verbosity: "high" } },
    });
    const applyChange = await changeRequested.promise;

    await expect(canStop()).resolves.toBe(false);

    applyChange();
    await waitForEvent(
      events,
      (event) => event.type === "request.completed" && event.requestId === "configure",
    );
    await expect(canStop()).resolves.toBe(true);
  });

  it.each([
    { name: "a compaction", method: "vendor/compaction", id: "compaction-1", running: "loading" },
    {
      name: "a transformer tool row",
      method: "vendor/tool",
      id: "vendor-tool-1",
      running: "running",
    },
  ])("refuses while $name is unfinished between turns", async ({ method, id, running }) => {
    const { events, agent, canStop } = await openProbedSession({
      transformers: [compaction, backgroundJobRow],
    });
    agent().notify(method, { status: running });
    await itemArrived(events, id, running);

    await expect(canStop()).resolves.toBe(false);

    agent().notify(method, { status: "completed" });
    await itemArrived(events, id, "completed");
    await expect(canStop()).resolves.toBe(true);
  });

  const backgroundTool = (toolCallId: string, status: "in_progress" | "completed") => ({
    sessionUpdate: "tool_call",
    toolCallId,
    title: toolCallId,
    status,
  });
  const holdsTurnExceptDaemons: AcpOptions = {
    deferTurnOnRunningTools: { keepsTurnOpen: (toolCall) => toolCall.title !== "daemon" },
  };

  it("refuses while a tool that holds turns open is running between turns", async () => {
    const { events, agent, canStop } = await openProbedSession({
      acpOptions: holdsTurnExceptDaemons,
    });
    notifySession(agent(), backgroundTool("job", "in_progress"));
    await itemArrived(events, "job", "running");

    await expect(canStop()).resolves.toBe(false);

    notifySession(agent(), backgroundTool("job", "completed"));
    await itemArrived(events, "job", "completed");
    await expect(canStop()).resolves.toBe(true);
  });

  it.each([
    { name: "a tool the provider lets turns end over", acpOptions: holdsTurnExceptDaemons },
    { name: "a provider that never holds turns for tools", acpOptions: undefined },
  ])("allows stopping over $name", async ({ acpOptions }) => {
    const { events, agent, canStop } = await openProbedSession({ acpOptions });
    notifySession(agent(), backgroundTool("daemon", "in_progress"));
    await itemArrived(events, "daemon", "running");

    await expect(canStop()).resolves.toBe(true);
  });
});

describe("ACP vendor session_state", () => {
  const backgroundActive = z.boolean().optional();
  const sessionStateSchema = z.union([
    z.object({ state: z.literal("running"), backgroundActive }),
    z.object({
      state: z.literal("idle"),
      stopReason: z.enum(["end_turn", "cancelled"]).optional(),
      backgroundActive,
    }),
    z.object({
      state: z.literal("idle"),
      stopReason: z.literal("error"),
      error: z.object({ message: z.string() }).optional(),
      backgroundActive,
    }),
  ]);
  type SessionState = z.infer<typeof sessionStateSchema>;

  const reportsState: AcpTransformer = {
    notification({ method, params }) {
      if (method === "_vendor/state") {
        return { type: "session_state", ...sessionStateSchema.parse(params) };
      }
      if (method === "_vendor/usage") return { type: "usage", usage: { outputTokens: 7 } };
      if (method !== "_vendor/note") return null;
      const { text } = params as { text: string };
      return { type: "timeline", item: { type: "assistant_message", id: text, text } };
    },
  };

  const reportState = (instance: ConnectorInstance, state: SessionState) =>
    instance.notify("_vendor/state", state);

  const openReportingSession = (options: Parameters<typeof openExtensionSession>[0] = {}) =>
    openProbedSession({
      ...options,
      transformers: [reportsState, ...(options.transformers ?? [])],
    });

  const turns = (events: ProviderEvent[]) =>
    events.flatMap((event) => (event.type === "session.turn" ? [event] : []));

  /** Waits for the `count`th turn the agent opened itself and returns its ID. */
  async function wakeStarted(events: ProviderEvent[], count = 1): Promise<string> {
    const wakes = () =>
      turns(events).filter((turn) => turn.state === "started" && !turn.turnId.startsWith("acp:m-"));
    await expect.poll(() => wakes().length).toBe(count);
    return wakes().at(-1)!.turnId;
  }

  /** Waits until every frame the agent has sent so far has been handled. */
  async function settled(provider: { events: ProviderEvent[]; agent: () => ConnectorInstance }) {
    const text = `settled-${provider.events.length}`;
    provider.agent().notify("_vendor/note", { text });
    await waitForEvent(
      provider.events,
      (event) => event.type === "timeline.item" && event.item.id === text,
    );
  }

  const assistantTexts = (events: ProviderEvent[]) =>
    events.flatMap((event) =>
      event.type === "timeline.item" && event.item.type === "assistant_message"
        ? [{ id: event.item.id, text: event.item.text }]
        : [],
    );

  /** Turn states, usage and assistant text in the order the host received them. */
  const turnStory = (events: ProviderEvent[]) =>
    events.flatMap((event) => {
      if (event.type === "session.turn") return [event.state];
      if (event.type === "session.usage") return ["usage"];
      if (event.type !== "timeline.item" || event.item.type !== "assistant_message") return [];
      return [event.item.text];
    });

  function interrupt(connection: ProviderConnection) {
    return connection.send({
      type: "session.interrupt",
      requestId: "interrupt",
      sessionId: "session-1",
    });
  }

  const interrupted = (events: ProviderEvent[]) =>
    waitForEvent(
      events,
      (event) => event.type === "request.completed" && event.requestId === "interrupt",
    );

  it("runs work the agent starts itself as a turn of its own", async () => {
    const provider = await openReportingSession();
    const { connection, events, agent, canStop } = provider;
    await sendPrompt(connection, "m-1");
    await turnEnded(events, "acp:m-1");
    notifySession(agent(), textUpdate("late words"));

    reportState(agent(), { state: "running" });
    notifySession(agent(), textUpdate("The build passed."));
    const turnId = await wakeStarted(events);
    await expect(canStop()).resolves.toBe(false);
    reportState(agent(), { state: "idle", stopReason: "end_turn" });

    expect(await turnEnded(events, turnId)).toMatchObject({ state: "completed" });
    const texts = assistantTexts(events);
    expect(texts.at(-1)!.text).toBe("The build passed.");
    expect(texts.at(-1)!.id).not.toBe(texts.at(-2)!.id);
    await expect(canStop()).resolves.toBe(true);
  });

  it.each([
    { reported: { stopReason: "cancelled" as const }, ended: { state: "canceled" } },
    {
      reported: { stopReason: "error" as const, error: { message: "quota reached" } },
      ended: { state: "failed", error: { message: "quota reached" } },
    },
    {
      reported: { stopReason: "error" as const },
      ended: { state: "failed", error: { message: expect.any(String) } },
    },
    { reported: {}, ended: { state: "completed" } },
  ])("ends the agent's turn as $ended.state for $reported", async ({ reported, ended }) => {
    const { events, agent } = await openReportingSession();
    reportState(agent(), { state: "running" });
    const turnId = await wakeStarted(events);

    reportState(agent(), { state: "idle", ...reported });

    expect(await turnEnded(events, turnId)).toMatchObject(ended);
  });

  it("keeps vendor updates in wire order with session updates", async () => {
    const { events, agent } = await openReportingSession();

    reportState(agent(), { state: "running" });
    notifySession(agent(), textUpdate("one "));
    notifySession(agent(), textUpdate("two"));
    agent().notify("_vendor/note", { text: "vendor row" });
    agent().notify("_vendor/usage", {});
    reportState(agent(), { state: "idle", stopReason: "end_turn" });

    const turnId = await wakeStarted(events);
    await turnEnded(events, turnId);
    expect(turnStory(events)).toEqual([
      "started",
      "one ",
      "one two",
      "vendor row",
      "usage",
      "completed",
    ]);
  });

  it("ignores repeated running and idle states", async () => {
    const provider = await openReportingSession();
    const { events, agent } = provider;

    reportState(agent(), { state: "idle" });
    reportState(agent(), { state: "running" });
    reportState(agent(), { state: "running" });
    reportState(agent(), { state: "idle", stopReason: "end_turn" });
    reportState(agent(), { state: "idle" });
    reportState(agent(), { state: "running" });
    reportState(agent(), { state: "idle", stopReason: "end_turn" });
    await settled(provider);

    const seen = turns(events);
    expect(seen.map((turn) => turn.state)).toEqual([
      "started",
      "completed",
      "started",
      "completed",
    ]);
    expect(seen[0]!.turnId).toBe(seen[1]!.turnId);
    expect(seen[2]!.turnId).toBe(seen[3]!.turnId);
    expect(seen[0]!.turnId).not.toBe(seen[2]!.turnId);
  });

  it("leaves a user's turn to its own prompt response", async () => {
    const provider = await openReportingSession({ harness: holdPrompts });
    const { connection, events, agent } = provider;
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    reportState(agent(), { state: "running" });
    reportState(agent(), { state: "idle", stopReason: "cancelled" });
    await settled(provider);
    expect(turns(events)).toMatchObject([{ turnId: "acp:m-1", state: "started" }]);

    agent().respond(heldPrompt(agent()), { stopReason: "end_turn" });
    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "completed" });
    await settled(provider);
    expect(turns(events)).toHaveLength(2);
  });

  it("opens the agent's turn when it starts right behind a prompt response", async () => {
    const { connection, events, agent } = await openReportingSession({ harness: holdPrompts });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    agent().respond(heldPrompt(agent()), { stopReason: "end_turn" });
    reportState(agent(), { state: "running" });

    const turnId = await wakeStarted(events);
    expect(turns(events)).toMatchObject([
      { turnId: "acp:m-1", state: "started" },
      { turnId: "acp:m-1", state: "completed" },
      { turnId, state: "started" },
    ]);
  });

  it("stops the agent's turn without closing the session", async () => {
    const { connection, events, agent } = await openReportingSession({
      harness: {
        handleMessage(instance, message) {
          if (!("method" in message) || message.method !== "session/cancel") return;
          reportState(instance, { state: "idle", stopReason: "cancelled" });
        },
      },
    });
    reportState(agent(), { state: "running" });
    const turnId = await wakeStarted(events);

    await interrupt(connection);

    await interrupted(events);
    expect(await turnEnded(events, turnId)).toMatchObject({ state: "canceled" });
    expect(events.some((event) => event.type === "session.closed")).toBe(false);
    await sendPrompt(connection, "m-1");
    expect(await turnEnded(events, "acp:m-1")).toMatchObject({ state: "completed" });
  });

  it("retires an agent that ignores Stop during its own turn", async () => {
    const { connection, events, agent } = await openReportingSession({
      acpOptions: { interruptGraceMs: 10, interruptKillGraceMs: 10 },
    });
    reportState(agent(), { state: "running" });
    const turnId = await wakeStarted(events);

    await interrupt(connection);

    expect(await turnEnded(events, turnId)).toMatchObject({ state: "canceled" });
    await waitForEvent(events, (event) => event.type === "session.closed");
  });

  it("steers a follow-up into the agent's turn", async () => {
    const { connection, events, agent } = await openReportingSession({
      transformers: [{ steer: async () => "steered" }],
    });
    reportState(agent(), { state: "running" });
    const turnId = await wakeStarted(events);

    await sendPrompt(connection, "m-1", "steer");

    const result = await waitForEvent(events, (event) => event.type === "session.prompt_result");
    expect(result).toMatchObject({ clientMessageId: "m-1", result: { type: "steer", turnId } });
    expect(countRequests(agent(), "session/prompt")).toBe(0);
    reportState(agent(), { state: "idle", stopReason: "end_turn" });
    expect(await turnEnded(events, turnId)).toMatchObject({ state: "completed" });
  });

  it("reports a refused follow-up so the host can send it as a prompt", async () => {
    const { connection, events, agent } = await openReportingSession({
      transformers: [{ steer: async () => "pass" }],
      acpOptions: { deferTurnOnRunningTools: { steerPendingPrompt: true } },
    });
    reportState(agent(), { state: "running" });
    await wakeStarted(events);

    await sendPrompt(connection, "m-1", "steer");

    const result = await waitForEvent(events, (event) => event.type === "session.prompt_result");
    expect(result).toMatchObject({ clientMessageId: "m-1", result: { type: "failed" } });
    expect(countRequests(agent(), "session/prompt")).toBe(0);
  });

  it("stops a turn the agent opened behind the one a new prompt replaces", async () => {
    const { connection, events, agent } = await openReportingSession({
      harness: {
        handleRequest: (instance, request) =>
          request.method === "session/prompt" && countRequests(instance, "session/prompt") === 1,
        handleMessage(instance, message) {
          if (!("method" in message) || message.method !== "session/cancel") return;
          if (turns(events).length === 1) {
            instance.respond(heldPrompt(instance), { stopReason: "cancelled" });
            reportState(instance, { state: "running" });
          } else reportState(instance, { state: "idle", stopReason: "cancelled" });
        },
      },
    });
    await sendPrompt(connection, "m-1");
    await expect.poll(() => heldPrompt(agent())).toBeTruthy();

    await sendPrompt(connection, "m-2");

    expect(await turnEnded(events, "acp:m-2")).toMatchObject({ state: "completed" });
    const turnId = await wakeStarted(events);
    expect(turns(events)).toMatchObject([
      { turnId: "acp:m-1", state: "started" },
      { turnId: "acp:m-1", state: "canceled" },
      { turnId, state: "started" },
      { turnId, state: "canceled" },
      { turnId: "acp:m-2", state: "started" },
      { turnId: "acp:m-2", state: "completed" },
    ]);
  });

  it("asks the user during the agent's turn", async () => {
    const forms: unknown[] = [];
    const ask = askingTransformer();
    const { connection, events, agent } = await openReportingSession({
      transformers: [
        ask.transformer,
        {
          async request(request, context) {
            if (request.method !== "_vendor/form") return { handled: false };
            const answer = await context.promptFormElicitation({
              message: "Which branch?",
              requestedSchema: {
                type: "object",
                properties: { branch: { type: "string", title: "Branch" } },
              },
            });
            forms.push(answer);
            return { handled: true, result: { action: answer.action } };
          },
        },
      ],
    });
    // The request follows the state on the wire before the runtime has handled either.
    reportState(agent(), { state: "running" });
    const form = agent().request("_vendor/form", {});
    await expect.poll(() => permissionRequests(events)).toHaveLength(1);
    const question = agent().request("_vendor/ask", {});
    await expect.poll(() => permissionRequests(events)).toHaveLength(2);

    const turnId = await wakeStarted(events);
    expect(
      events.flatMap((event) => (event.type === "session.permission" ? [event.turnId] : [])),
    ).toEqual([turnId, turnId]);
    await connection.send({
      type: "session.permission",
      sessionId: "session-1",
      permissionId: permissionRequests(events)[1]!.id,
      response: { behavior: "allow" },
    });
    await question;
    expect(ask.answers).toMatchObject([{ behavior: "allow" }]);

    reportState(agent(), { state: "idle", stopReason: "end_turn" });
    await form;
    expect(forms).toEqual([{ action: "cancel" }]);
  });

  it.each([
    {
      route: "session/request_permission",
      params: {
        sessionId: "connector-session",
        toolCall: { toolCallId: "deploy", title: "Deploy", kind: "execute" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
      response: { behavior: "allow" as const },
      answered: { outcome: { outcome: "selected", optionId: "allow" } },
    },
    {
      route: "elicitation/create",
      params: {
        sessionId: "connector-session",
        mode: "form",
        message: "Which branch?",
        requestedSchema: {
          type: "object",
          properties: { branch: { type: "string", title: "Branch" } },
        },
      },
      response: { behavior: "deny" as const },
      answered: { action: "decline" },
    },
    {
      route: "_vendor/ask",
      params: {},
      response: { behavior: "allow" as const },
      answered: { outcome: "allow" },
    },
  ])(
    "keeps a $route question that arrives while the answered prompt settles",
    async ({ route, params, response, answered }) => {
      const { connection, events, agent } = await openReportingSession({
        harness: holdPrompts,
        transformers: [askingTransformer().transformer],
      });
      await sendPrompt(connection, "m-1");
      await expect.poll(() => heldPrompt(agent())).toBeTruthy();

      agent().respond(heldPrompt(agent()), { stopReason: "end_turn" });
      reportState(agent(), { state: "running" });
      const answer = agent().request(route, params);

      const turnId = await wakeStarted(events);
      const asked = await waitForEvent(events, (event) => event.type === "session.permission");
      expect(asked).toMatchObject({ turnId });
      await connection.send({
        type: "session.permission",
        sessionId: "session-1",
        permissionId: permissionRequests(events)[0]!.id,
        response,
      });
      await expect(answer).resolves.toMatchObject(answered);
    },
  );

  it("keeps the runtime while background work is reported, and only until it clears", async () => {
    const provider = await openReportingSession();
    const { events, agent, canStop } = provider;

    reportState(agent(), { state: "idle", backgroundActive: true });
    await settled(provider);
    await expect(canStop()).resolves.toBe(false);
    expect(turns(events)).toEqual([]);

    reportState(agent(), { state: "running" });
    reportState(agent(), { state: "idle", stopReason: "end_turn" });
    await settled(provider);
    await expect(canStop()).resolves.toBe(false);

    reportState(agent(), { state: "idle", backgroundActive: false });
    await settled(provider);
    await expect(canStop()).resolves.toBe(true);
  });

  it("fails the agent's turn when the agent exits during it", async () => {
    const { events, agent } = await openReportingSession();
    reportState(agent(), { state: "running" });
    const turnId = await wakeStarted(events);

    agent().closeFromAgent();

    await waitForEvent(events, (event) => event.type === "session.runtime_failed");
    expect(turns(events).at(-1)).toMatchObject({
      turnId,
      state: "failed",
      error: { message: "ACP transport closed unexpectedly" },
    });
  });

  it("ignores states replayed with a loaded session's history", async () => {
    const provider = await openReportingSession({
      harness: {
        capabilities: { loadSession: true },
        handleRequest(instance, request) {
          if (request.method !== "session/load") return false;
          reportState(instance, { state: "running", backgroundActive: true });
          notifySession(instance, textUpdate("earlier reply"), "saved");
          instance.respond(request, {});
          return true;
        },
      },
      open: {
        persistence: { version: 1, data: { sessionId: "saved" } },
        history: "replay",
      },
    });
    await settled(provider);

    expect(turns(provider.events)).toEqual([]);
    await expect(provider.canStop()).resolves.toBe(true);
  });

  it("opens a turn that began while the session was opening once it is ready", async () => {
    const { events } = await openReportingSession({
      harness: {
        handleRequest(instance, request) {
          if (request.method !== "session/new") return false;
          instance.respond(request, { sessionId: "connector-session" });
          reportState(instance, { state: "running" });
          return true;
        },
      },
    });

    const turnId = await wakeStarted(events);
    const ready = events.findIndex((event) => event.type === "session.ready");
    const started = events.findIndex(
      (event) => event.type === "session.turn" && event.turnId === turnId,
    );
    expect(started).toBeGreaterThan(ready);
  });
});
