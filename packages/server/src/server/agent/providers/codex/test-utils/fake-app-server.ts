import type { Logger } from "pino";
import { CodexAppServerAgentClient } from "../../codex-app-server-agent.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import type { AgentSession, AgentStreamEvent } from "../../../agent-sdk-types.js";
import { CODEX_PROVIDER_LINE_BYTES } from "../app-server-transport.js";

/** A handler result that the fake writes as a response line past the provider line cap. */
export const OVERSIZED_RESPONSE = Symbol("oversized Codex response");

type JsonObject = Record<string, unknown>;
type FakeCodexAppServerHandler = (params: unknown) => unknown;
interface FakeSubAgentActivity {
  callId: string;
  threadId: string;
  agentPath: string;
  kind: "started" | "interacted" | "interrupted" | "completed";
  parentThreadId?: string;
}
interface FakeCommand {
  threadId: string;
  callId: string;
  command: string;
}
interface FakeLegacyCommand extends FakeCommand {
  output: string;
}
interface FakeSilentCommand extends FakeCommand {
  cwd: string;
}
interface FakeTerminalCommand {
  threadId: string;
  turnId: string;
  itemId: string;
  processId?: string;
  command: string;
}
interface FakeTerminalInput {
  threadId: string;
  turnId: string;
  itemId: string;
  processId: string;
  text: string;
}
interface FakeFileChange {
  threadId: string;
  turnId: string;
  callId: string;
  path: string;
  diff: string;
}
interface FakeLegacyPatch {
  threadId: string;
  callId: string;
  path: string;
  diff: string;
}
interface FakeHookCompletion {
  threadId: string;
  turnId: string | null;
  eventName: string;
  status: string;
  entries: Array<{ kind: string; text: string }>;
}
type CodexAppServerChildProcess = ChildProcessWithoutNullStreams & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};

export interface FakeCodexAppServer {
  readonly child: CodexAppServerChildProcess;
  readonly recordedRollbacks: JsonObject[];
  requests(): readonly JsonObject[];
  assertNoErrors(): void;
  waitForTurnStart(occurrence?: number): Promise<JsonObject>;
  waitForRequest(method: string): Promise<JsonObject>;
  disconnect(): void;
  nextResponse(): Promise<string>;
  startsTurn(params: { threadId: string; turnId?: string }): void;
  startsCompaction(params: { threadId: string; itemId: string }): void;
  updatesPlan(params: { threadId: string; steps: string[] }): void;
  acceptsUserMessage(params: {
    threadId: string;
    turnId: string;
    itemId: string;
    text: string;
  }): void;
  addsHookContext(params: { threadId: string; turnId: string; itemId: string; text: string }): void;
  completesHook(params: FakeHookCompletion): void;
  completeTurn(params?: {
    threadId?: string;
    status?: "completed" | "failed" | "interrupted";
    error?: { message: string; codexErrorInfo?: unknown } | null;
  }): void;
  reportsTurnError(params: {
    threadId: string;
    turnId: string;
    message: string;
    additionalDetails?: string;
    willRetry: boolean;
  }): void;
  warns(params: { threadId: string | null; message: string }): void;
  startsSubAgent(params: {
    callId: string;
    threadId: string;
    agentPath: string;
    parentThreadId?: string;
  }): void;
  startsLegacyOnlySubAgent(params: {
    callId: string;
    threadId: string;
    agentPath: string;
    parentThreadId?: string;
  }): void;
  beginsSubAgentActivity(params: FakeSubAgentActivity): void;
  completesSubAgentActivity(params: FakeSubAgentActivity): void;
  completesCompaction(params: { threadId: string; itemId: string }): void;
  startsLegacyCommand(params: FakeCommand): void;
  runsLegacyCommand(params: FakeLegacyCommand): void;
  startsFileChange(params: FakeFileChange): void;
  appliesLegacyPatch(params: FakeLegacyPatch): void;
  completesCommand(params: FakeLegacyCommand): void;
  completesSilentCommand(params: FakeSilentCommand): void;
  completesSilentLegacyCommand(params: FakeSilentCommand): void;
  startsTerminalCommand(params: FakeTerminalCommand): void;
  /** Codex settles a command or file change the user denied as `declined`. */
  declinesCommand(params: FakeTerminalCommand): void;
  declinesFileChange(params: FakeFileChange): void;
  typesIntoTerminal(params: FakeTerminalInput): void;
  says(params: { threadId: string; itemId?: string; text: string; chunks?: string[] }): void;
  requestCommandApproval(params: {
    itemId: string;
    approvalId?: string;
    threadId: string;
    turnId: string;
    command: string;
    cwd: string;
    reason: string;
  }): void;
  /** Keyed by `approvalId` when the request carried one, otherwise by `itemId`. */
  waitForCommandApprovalDecision(callbackId: string): Promise<unknown>;
  requestFileChangeApproval(params: {
    itemId: string;
    threadId: string;
    turnId: string;
    reason: string;
  }): void;
  requestUserInput(params: {
    itemId: string;
    threadId: string;
    turnId: string;
    questions: Array<Record<string, unknown>>;
  }): void;
  waitForApprovalDecision(itemId: string): Promise<unknown>;
  requestMcpElicitation(params: {
    threadId: string;
    turnId: string | null;
    serverName: string;
    message: string;
    requestedSchema: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  }): void;
  waitForMcpElicitationDecision(): Promise<unknown>;
  resolvesMcpElicitation(): void;
}

export function createCodexAppServerChildProcess(): CodexAppServerChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
  }) as CodexAppServerChildProcess;
  // A real ChildProcess closes its stdio after exit, then emits close.
  child.once("exit", (code, signal) => {
    queueMicrotask(() => child.emit("close", code, signal));
  });
  child.kill = ((signal?: NodeJS.Signals | number) => {
    queueMicrotask(() => child.emit("exit", null, signal ?? null));
    return true;
  }) as ChildProcessWithoutNullStreams["kill"];
  return child;
}

export function createFakeCodexAppServer(
  handlers: Record<string, FakeCodexAppServerHandler> = {},
): FakeCodexAppServer {
  const child = createCodexAppServerChildProcess();
  const recordedRollbacks: JsonObject[] = [];
  let nextTurnId = 1;
  let activeTurnId: string | null = null;
  const pendingInterrupts: Array<{ id: number }> = [];
  const PENDING_RESPONSE = Symbol("pending");
  const responseHandlers: Record<string, FakeCodexAppServerHandler> = {
    initialize: () => ({ userAgent: "codex/0.150.0" }),
    "collaborationMode/list": () => ({ data: [] }),
    "config/read": () => ({ config: {} }),
    getUserSavedConfig: () => ({ config: {} }),
    "model/list": () => ({
      data: [
        {
          id: "gpt-5.4",
          isDefault: true,
          defaultReasoningEffort: "medium",
        },
      ],
    }),
    "skills/list": () => ({ data: [] }),
    "thread/start": () => ({ thread: { id: "thread-1" } }),
    "thread/loaded/list": () => ({ data: [] }),
    "thread/backgroundTerminals/list": () => ({ data: [], nextCursor: null }),
    "thread/resume": () => ({}),
    "thread/inject_items": () => ({}),
    "turn/start": () => ({ turn: { id: `fake-turn-${nextTurnId++}` } }),
    "turn/interrupt": (params) => {
      const turnId = toJsonObject(params).turnId;
      if (turnId === "") {
        return {};
      }
      if (typeof turnId === "string" && activeTurnId !== null && activeTurnId !== turnId) {
        return {
          __jsonRpcError: {
            code: -32600,
            message: `expected active turn id ${turnId} but found ${activeTurnId}`,
          },
        };
      }
      if (activeTurnId === null || activeTurnId !== turnId) {
        return {
          __jsonRpcError: {
            code: -32600,
            message: "no active turn to interrupt",
          },
        };
      }
      return PENDING_RESPONSE;
    },
    "thread/fork": (params) => ({
      thread: {
        id: "forked-thread",
        sessionId: "forked-session",
        forkedFromId: toJsonObject(params).threadId,
        turns: [],
      },
      model: "gpt-5.4",
      modelProvider: "openai",
      serviceTier: null,
      cwd: "/workspace/project",
      runtimeWorkspaceRoots: [],
      instructionSources: [],
      approvalPolicy: "on-request",
      approvalsReviewer: null,
      sandbox: { type: "workspaceWrite", networkAccess: false },
      activePermissionProfile: null,
      reasoningEffort: null,
    }),
    "thread/rollback": (params) => {
      const rollback = toJsonObject(params);
      recordedRollbacks.push(rollback);
      return {
        thread: {
          id: typeof rollback.threadId === "string" ? rollback.threadId : "forked-thread",
          sessionId: "forked-session",
          forkedFromId: "thread-1",
          turns: [],
        },
      };
    },
    "thread/read": () => ({ thread: { turns: [] } }),
    ...handlers,
  };
  const messages: JsonObject[] = [];
  const errors: Error[] = [];
  const approvalRequestIds = new Map<string, number>();
  let mcpElicitationRequestId: number | undefined;
  const waiters = new Set<{
    predicate: (message: JsonObject) => boolean;
    resolve: (message: JsonObject) => void;
  }>();
  let buffer = "";
  let nextServerRequestId = 1;

  function processMessage(message: JsonObject): void {
    messages.push(message);
    for (const waiter of Array.from(waiters)) {
      if (waiter.predicate(message)) {
        waiters.delete(waiter);
        waiter.resolve(message);
      }
    }

    if (typeof message.id !== "number" || typeof message.method !== "string") {
      return;
    }

    const handler = responseHandlers[message.method];
    if (!handler) {
      errors.push(new Error(`Unexpected Codex app-server request: ${message.method}`));
      return;
    }

    let response: unknown;
    try {
      response = handler(message.params);
    } catch (error) {
      response = Promise.reject(error);
    }
    Promise.resolve(response)
      .then((result) => {
        if (result === PENDING_RESPONSE) {
          pendingInterrupts.push({ id: message.id as number });
          return undefined;
        }
        if (result === OVERSIZED_RESPONSE) {
          writeOversizedResponse(message.id as number);
          return undefined;
        }
        const rpcError = toJsonObject(result).__jsonRpcError;
        if (rpcError) {
          child.stdout.write(`${JSON.stringify({ id: message.id, error: rpcError })}\n`);
          return undefined;
        }
        child.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
        return undefined;
      })
      .catch((error) => {
        child.stdout.write(
          `${JSON.stringify({
            id: message.id,
            error: { message: error instanceof Error ? error.message : String(error) },
          })}\n`,
        );
        return undefined;
      });
  }

  child.stdin.on("data", (chunk) => {
    buffer += chunk.toString();
    for (;;) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        break;
      }
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          processMessage(parsed as JsonObject);
        }
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
  });

  function waitForMessage(
    predicate: (message: JsonObject) => boolean,
    label: string,
  ): Promise<JsonObject> {
    const existing = messages.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`Timed out waiting for ${label}`));
      }, 1000);
      const waiter = {
        predicate,
        resolve: (message: JsonObject) => {
          clearTimeout(timeout);
          resolve(message);
        },
      };
      waiters.add(waiter);
    });
  }

  function writeSubAgentActivity(
    method: "item/started" | "item/completed",
    params: FakeSubAgentActivity,
  ): void {
    writeNotification(method, {
      threadId: params.parentThreadId ?? "thread-1",
      item: {
        type: "subAgentActivity",
        id: params.callId,
        kind: params.kind,
        agentThreadId: params.threadId,
        agentPath: params.agentPath,
      },
    });
  }

  // Codex writes `id` first, then a result past the provider line cap.
  function writeOversizedResponse(id: number): void {
    child.stdout.write(`{"id":${id},"result":{"data":[{"item":{"text":"`);
    const chunk = Buffer.alloc(1024 * 1024, "x");
    for (let written = 0; written <= CODEX_PROVIDER_LINE_BYTES; written += chunk.byteLength) {
      child.stdout.write(chunk);
    }
    child.stdout.write('"}}]}}\n');
  }

  function writeNotification(method: string, params: JsonObject): void {
    child.stdout.write(`${JSON.stringify({ method, params })}\n`);
  }

  function completeItem(threadId: string, item: JsonObject): void {
    writeNotification("item/completed", { threadId, item });
  }

  function writeLegacyEvent(threadId: string, method: string, msg: JsonObject): void {
    writeNotification(method, { threadId, msg });
  }

  function startsLegacyCommand(params: FakeCommand): void {
    writeLegacyEvent(params.threadId, "codex/event/exec_command_begin", {
      type: "exec_command_begin",
      call_id: params.callId,
      command: params.command,
    });
  }

  return {
    child,
    recordedRollbacks,
    requests() {
      return messages;
    },
    assertNoErrors() {
      if (errors.length > 0) {
        throw errors[0];
      }
    },
    async waitForTurnStart(occurrence = 1) {
      let starts = 0;
      const message = await waitForMessage((candidate) => {
        if (candidate.method !== "turn/start") return false;
        starts += 1;
        return starts === occurrence;
      }, "turn start request");
      return toJsonObject(message.params);
    },
    async waitForRequest(method) {
      const message = await waitForMessage(
        (candidate) => candidate.method === method,
        `${method} request`,
      );
      return toJsonObject(message.params);
    },
    disconnect() {
      child.emit("exit", null, "SIGTERM");
    },
    nextResponse() {
      return new Promise<string>((resolve) => {
        child.stdin.once("data", (chunk) => resolve(chunk.toString()));
      });
    },
    startsTurn(params) {
      const turnId = params.turnId ?? `turn-${params.threadId}`;
      activeTurnId = turnId;
      child.stdout.write(
        `${JSON.stringify({
          method: "turn/started",
          params: {
            threadId: params.threadId,
            turn: { id: turnId },
          },
        })}\n`,
      );
    },
    startsCompaction(params) {
      writeNotification("item/started", {
        threadId: params.threadId,
        item: { type: "contextCompaction", id: params.itemId },
      });
    },
    updatesPlan(params) {
      child.stdout.write(
        `${JSON.stringify({
          method: "turn/plan/updated",
          params: {
            threadId: params.threadId,
            plan: params.steps.map((step) => ({ step, status: "pending" })),
          },
        })}\n`,
      );
    },
    acceptsUserMessage({ threadId, turnId, itemId, text }) {
      const params = {
        threadId,
        turnId,
        item: { type: "userMessage", id: itemId, content: [{ type: "text", text }] },
      };
      writeNotification("item/started", params);
      writeNotification("item/completed", params);
    },
    addsHookContext({ threadId, turnId, itemId, text }) {
      const params = {
        threadId,
        turnId,
        item: { type: "hookPrompt", id: itemId, fragments: [{ text, hookRunId: "hook-run" }] },
      };
      writeNotification("item/started", params);
      writeNotification("item/completed", params);
    },
    completesHook({ threadId, turnId, ...run }) {
      writeNotification("hook/completed", { threadId, turnId, run });
    },
    completeTurn(params = {}) {
      activeTurnId = null;
      // Mirror codex-rs bespoke_event_handling: reply to pending turn/interrupt
      // requests on TurnAborted, then immediately emit turn/completed.
      for (const pending of pendingInterrupts.splice(0)) {
        child.stdout.write(`${JSON.stringify({ id: pending.id, result: {} })}\n`);
      }
      child.stdout.write(
        `${JSON.stringify({
          method: "turn/completed",
          params: {
            threadId: params.threadId ?? "thread-1",
            turn: {
              status: params.status ?? "completed",
              error: params.error ?? null,
            },
          },
        })}\n`,
      );
    },
    reportsTurnError(params) {
      writeNotification("error", {
        threadId: params.threadId,
        turnId: params.turnId,
        willRetry: params.willRetry,
        error: {
          message: params.message,
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          additionalDetails: params.additionalDetails ?? null,
        },
      });
    },
    warns(params) {
      writeNotification("warning", { threadId: params.threadId, message: params.message });
    },
    startsSubAgent(params) {
      writeSubAgentActivity("item/completed", { ...params, kind: "started" });
    },
    startsLegacyOnlySubAgent(params) {
      writeLegacyEvent(params.parentThreadId ?? "thread-1", "codex/event/item_completed", {
        type: "item_completed",
        item: {
          type: "subAgentActivity",
          id: params.callId,
          kind: "started",
          agentThreadId: params.threadId,
          agentPath: params.agentPath,
        },
      });
    },
    beginsSubAgentActivity(params) {
      writeSubAgentActivity("item/started", params);
    },
    completesSubAgentActivity(params) {
      writeSubAgentActivity("item/completed", params);
    },
    completesCompaction(params) {
      completeItem(params.threadId, { type: "contextCompaction", id: params.itemId });
    },
    startsLegacyCommand,
    runsLegacyCommand(params) {
      startsLegacyCommand(params);
      writeLegacyEvent(params.threadId, "codex/event/exec_command_output_delta", {
        type: "exec_command_output_delta",
        call_id: params.callId,
        chunk: params.output,
      });
      writeLegacyEvent(params.threadId, "codex/event/exec_command_end", {
        type: "exec_command_end",
        call_id: params.callId,
        command: params.command,
        exit_code: 0,
        success: true,
      });
    },
    startsFileChange(params) {
      writeNotification("item/started", {
        threadId: params.threadId,
        turnId: params.turnId,
        item: {
          type: "fileChange",
          id: params.callId,
          status: "inProgress",
          changes: [
            { path: params.path, kind: { type: "update", move_path: null }, diff: params.diff },
          ],
        },
      });
    },
    appliesLegacyPatch(params) {
      const changes = [
        {
          path: params.path,
          kind: "modify",
          unified_diff: params.diff,
        },
      ];
      for (const [method, type] of [
        ["codex/event/patch_apply_begin", "patch_apply_begin"],
        ["codex/event/patch_apply_end", "patch_apply_end"],
      ] as const) {
        writeLegacyEvent(params.threadId, method, {
          type,
          call_id: params.callId,
          changes,
          ...(type === "patch_apply_end" ? { success: true } : {}),
        });
      }
    },
    completesCommand(params) {
      completeItem(params.threadId, {
        type: "commandExecution",
        id: params.callId,
        status: "completed",
        command: params.command,
        aggregatedOutput: params.output,
        exitCode: 0,
      });
    },
    completesSilentCommand(params) {
      completeItem(params.threadId, {
        type: "commandExecution",
        id: params.callId,
        status: "completed",
        command: params.command,
        cwd: params.cwd,
        aggregatedOutput: null,
        exitCode: 0,
      });
    },
    completesSilentLegacyCommand(params) {
      writeLegacyEvent(params.threadId, "codex/event/exec_command_end", {
        type: "exec_command_end",
        call_id: params.callId,
        command: params.command,
        cwd: params.cwd,
        aggregatedOutput: null,
        exit_code: 0,
        success: true,
      });
    },
    startsTerminalCommand(params) {
      writeNotification("item/started", {
        threadId: params.threadId,
        turnId: params.turnId,
        item: {
          type: "commandExecution",
          id: params.itemId,
          status: "inProgress",
          command: params.command,
          processId: params.processId,
        },
      });
    },
    declinesCommand(params) {
      writeNotification("item/completed", {
        threadId: params.threadId,
        turnId: params.turnId,
        item: {
          type: "commandExecution",
          id: params.itemId,
          status: "declined",
          command: params.command,
          aggregatedOutput: null,
          exitCode: null,
        },
      });
    },
    declinesFileChange(params) {
      writeNotification("item/completed", {
        threadId: params.threadId,
        turnId: params.turnId,
        item: {
          type: "fileChange",
          id: params.callId,
          status: "declined",
          changes: [
            { path: params.path, kind: { type: "update", move_path: null }, diff: params.diff },
          ],
        },
      });
    },
    typesIntoTerminal(params) {
      writeNotification("item/commandExecution/terminalInteraction", {
        threadId: params.threadId,
        turnId: params.turnId,
        itemId: params.itemId,
        processId: params.processId,
        stdin: params.text,
      });
    },
    says(params) {
      if (params.itemId) {
        for (const chunk of params.chunks ?? [params.text]) {
          child.stdout.write(
            `${JSON.stringify({
              method: "item/agentMessage/delta",
              params: {
                threadId: params.threadId,
                itemId: params.itemId,
                delta: chunk,
              },
            })}\n`,
          );
        }
      }
      completeItem(params.threadId, {
        type: "agentMessage",
        ...(params.itemId ? { id: params.itemId } : {}),
        text: params.text,
      });
    },
    requestCommandApproval(params) {
      const requestId = nextServerRequestId;
      nextServerRequestId += 1;
      approvalRequestIds.set(params.approvalId ?? params.itemId, requestId);
      child.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "item/commandExecution/requestApproval",
          params,
        })}\n`,
      );
    },
    async waitForCommandApprovalDecision(callbackId) {
      return await this.waitForApprovalDecision(callbackId);
    },
    requestFileChangeApproval(params) {
      const requestId = nextServerRequestId;
      nextServerRequestId += 1;
      approvalRequestIds.set(params.itemId, requestId);
      child.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "item/fileChange/requestApproval",
          params,
        })}\n`,
      );
    },
    requestUserInput(params) {
      const requestId = nextServerRequestId;
      nextServerRequestId += 1;
      approvalRequestIds.set(params.itemId, requestId);
      child.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "item/tool/requestUserInput",
          params,
        })}\n`,
      );
    },
    async waitForApprovalDecision(itemId) {
      const requestId = approvalRequestIds.get(itemId);
      if (requestId === undefined) {
        throw new Error(`No pending fake Codex app-server approval for ${itemId}`);
      }
      const message = await waitForMessage(
        (candidate) =>
          candidate.id === requestId && !("method" in candidate) && "result" in candidate,
        "command approval response",
      );
      return message.result;
    },
    requestMcpElicitation(params) {
      const requestId = nextServerRequestId;
      nextServerRequestId += 1;
      mcpElicitationRequestId = requestId;
      child.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "mcpServer/elicitation/request",
          params: {
            mode: "openai/form",
            _meta: null,
            ...params,
          },
        })}\n`,
      );
    },
    async waitForMcpElicitationDecision() {
      if (mcpElicitationRequestId === undefined) {
        throw new Error("No pending fake Codex app-server MCP elicitation");
      }
      const message = await waitForMessage(
        (candidate) =>
          candidate.id === mcpElicitationRequestId &&
          !("method" in candidate) &&
          "result" in candidate,
        "MCP elicitation response",
      );
      return message.result;
    },
    resolvesMcpElicitation() {
      if (mcpElicitationRequestId === undefined) {
        throw new Error("No pending fake Codex app-server MCP elicitation");
      }
      writeNotification("serverRequest/resolved", { requestId: mcpElicitationRequestId });
    },
  };
}

function toJsonObject(value: unknown): JsonObject {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonObject;
  }
  return {};
}

type StreamEventType = AgentStreamEvent["type"];
type StreamEventOfType<TType extends StreamEventType> = Extract<AgentStreamEvent, { type: TType }>;

export function waitForNextEvent<TType extends StreamEventType>(
  session: AgentSession,
  type: TType | readonly TType[],
  accepts?: (event: StreamEventOfType<TType>) => boolean,
): Promise<StreamEventOfType<TType>> {
  const types: readonly StreamEventType[] = typeof type === "string" ? [type] : type;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timed out waiting for ${types.join(" or ")}`));
    }, 1000);
    const unsubscribe = session.subscribe((event) => {
      if (!types.includes(event.type)) {
        return;
      }
      const typedEvent = event as StreamEventOfType<TType>;
      if (accepts && !accepts(typedEvent)) {
        return;
      }
      clearTimeout(timeout);
      unsubscribe();
      resolve(typedEvent);
    });
  });
}

export function waitForNextTurnCompletion(session: AgentSession) {
  return waitForNextEvent(session, ["turn_completed", "turn_failed", "turn_canceled"]);
}

type TimelineEvent = StreamEventOfType<"timeline">;
type ProviderSubagentEvent = StreamEventOfType<"provider_subagent">;

export function waitForNextPermission(
  session: AgentSession,
): Promise<StreamEventOfType<"permission_requested">> {
  return waitForNextEvent(session, "permission_requested");
}

export function waitForNextTimelineItem(session: AgentSession): Promise<TimelineEvent> {
  return waitForNextEvent(session, "timeline");
}

export function waitForTimelineToolCall(
  session: AgentSession,
  callId: string,
): Promise<TimelineEvent> {
  return waitForNextEvent(
    session,
    "timeline",
    (event) => event.item.type === "tool_call" && event.item.callId === callId,
  );
}

export function waitForProviderSubagent(
  session: AgentSession,
  id: string,
): Promise<ProviderSubagentEvent> {
  return waitForNextEvent(session, "provider_subagent", (event) => event.event.id === id);
}

export interface FakeCodexHistoryTurn {
  id: string;
  startedAt?: number;
  completedAt?: number;
  items: JsonObject[];
}

export interface FakeCodexHistoryThread {
  /** Omitted on Codex builds older than 0.143, which only have legacy history. */
  historyMode?: "legacy" | "paginated";
  turns: FakeCodexHistoryTurn[];
}

export interface FakeCodexHistoryOptions {
  /** Any response carrying one of these items is written past the line cap. */
  oversizedItemIds?: string[];
}

/**
 * Codex's persisted thread history: `thread/read` for metadata and legacy full
 * reads, `thread/items/list` for paginated threads. Paginated threads reject
 * the full read as Codex 0.145 and 0.146 do.
 */
export function fakeCodexThreadHistory(
  threads: Record<string, FakeCodexHistoryThread>,
  options: FakeCodexHistoryOptions = {},
): Record<string, FakeCodexAppServerHandler> {
  const oversizedItemIds = new Set(options.oversizedItemIds ?? []);
  const isOversized = (items: JsonObject[]) =>
    items.some((item) => oversizedItemIds.has(String(item.id)));

  function readThread(params: unknown): { id: string; thread: FakeCodexHistoryThread } {
    const id = String(toJsonObject(params).threadId);
    const thread = threads[id];
    if (!thread) throw new Error(`thread not found: ${id}`);
    return { id, thread };
  }

  return {
    "thread/read": (params) => {
      const { id, thread } = readThread(params);
      if (!toJsonObject(params).includeTurns) {
        return {
          thread: { id, ...(thread.historyMode ? { historyMode: thread.historyMode } : {}) },
        };
      }
      if (thread.historyMode === "paginated") {
        throw new Error("paginated threads do not support thread/read(includeTurns=true)");
      }
      if (isOversized(thread.turns.flatMap((turn) => turn.items))) return OVERSIZED_RESPONSE;
      return { thread: { id, turns: thread.turns } };
    },
    "thread/items/list": (params) => {
      const { thread } = readThread(params);
      if (thread.historyMode !== "paginated") {
        throw new Error("thread/items/list is not supported for legacy threads");
      }
      const request = toJsonObject(params);
      // Codex records each item's own times; the fake gives every item its turn's.
      const rows = thread.turns.flatMap((turn) =>
        turn.items.map((item) => ({
          turnId: turn.id,
          item,
          startedAtMs: turn.startedAt === undefined ? null : turn.startedAt * 1000,
          completedAtMs: turn.completedAt === undefined ? null : turn.completedAt * 1000,
        })),
      );
      const limit = Math.min(typeof request.limit === "number" ? request.limit : 25, 100);
      const start =
        typeof request.cursor === "string" ? Number(request.cursor.slice("cursor-".length)) : 0;
      const end = Math.min(rows.length, start + limit);
      const data = rows.slice(start, end);
      if (isOversized(data.map((row) => row.item))) return OVERSIZED_RESPONSE;
      return { data, nextCursor: end < rows.length ? `cursor-${end}` : null };
    },
  };
}

export function createGoalTestProvider(logger: Logger) {
  const appServer = createFakeCodexAppServer({
    "thread/loaded/list": () => ({ data: ["thread-1"] }),
    "thread/goal/set": () => ({}),
    "thread/goal/clear": () => ({}),
  });
  const client = new CodexAppServerAgentClient(
    logger,
    {
      command: {
        mode: "replace",
        argv: [process.execPath, "-e", "console.log('codex-cli 0.162.1')", "--"],
      },
    },
    {
      appServerProcess: {
        resolvePrefix: async () => ({ command: "codex", args: [] }),
        spawn: () => appServer.child,
      },
    },
  );
  return { client, appServer };
}
