import type { Logger } from "pino";

import {
  addModelVisibleStructuredContent,
  serializePaseoToolInputParameters,
} from "../../tools/paseo-tool-serialization.js";
import type { PaseoToolCatalog, PaseoToolResult } from "../../tools/types.js";
import type { OmpRuntimeSession } from "./runtime.js";
import type { OmpMcpBridge } from "./mcp-bridge.js";
import type {
  OmpAgentToolResult,
  OmpRpcHostToolCallRequest,
  OmpRpcHostToolDefinition,
  OmpRpcHostToolResult,
  OmpRpcHostToolUpdate,
} from "./rpc-types.js";

interface PendingOmpHostToolCall {
  controller: AbortController;
  canceled: boolean;
}

interface OmpHostToolRouterInput {
  runtimeSession: OmpRuntimeSession;
  catalog?: PaseoToolCatalog;
  bridge?: OmpMcpBridge;
  logger: Logger;
}

export function serializeOmpHostTools(catalog: PaseoToolCatalog): OmpRpcHostToolDefinition[] {
  return [...catalog.tools.values()].map((tool) => {
    const definition: OmpRpcHostToolDefinition = {
      name: tool.name,
      description: tool.description,
      loadMode: "essential",
      parameters: serializePaseoToolInputParameters(tool),
    };
    if (tool.title) {
      definition.label = tool.title;
    }
    return definition;
  });
}

export function handleOmpHostToolRuntimeEvent(
  event: unknown,
  router: OmpHostToolRouter | undefined,
  runtimeSession: OmpRuntimeSession,
  logger: Logger,
): boolean {
  if (!isRecord(event)) {
    return false;
  }

  switch (event.type) {
    case "host_tool_call":
      if (isOmpHostToolCallRequest(event)) {
        if (!router) {
          sendMissingCatalogResult(runtimeSession, event);
          return true;
        }
        router.handleCall(event);
        return true;
      }
      logger.debug({ event }, "Dropped malformed OMP host tool frame");
      return true;

    case "host_tool_cancel":
      if (typeof event.id === "string" && typeof event.targetId === "string") {
        router?.handleCancel(event.targetId);
        return true;
      }
      logger.debug({ event }, "Dropped malformed OMP host tool frame");
      return true;

    case "host_tool_update":
      if (typeof event.id === "string" && isOmpAgentToolResult(event.partialResult)) {
        logger.debug({ id: event.id }, "Ignoring unexpected inbound OMP host tool update");
        return true;
      }
      logger.debug({ event }, "Dropped malformed OMP host tool frame");
      return true;

    default:
      return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOmpHostToolCallRequest(
  event: Record<string, unknown>,
): event is OmpRpcHostToolCallRequest {
  return (
    typeof event.id === "string" &&
    typeof event.toolCallId === "string" &&
    typeof event.toolName === "string" &&
    isRecord(event.arguments)
  );
}

function isOmpAgentToolResult(value: unknown): value is OmpAgentToolResult {
  if (!isRecord(value)) {
    return false;
  }
  const content = value.content;
  if (!Array.isArray(content)) {
    return false;
  }
  if (value.isError !== undefined && typeof value.isError !== "boolean") {
    return false;
  }
  for (let i = 0; i < content.length; i++) {
    const item = content[i];
    if (
      !isRecord(item) ||
      typeof item.type !== "string" ||
      (item.text !== undefined && typeof item.text !== "string")
    ) {
      return false;
    }
  }
  return true;
}

function sendMissingCatalogResult(
  runtimeSession: OmpRuntimeSession,
  request: OmpRpcHostToolCallRequest,
): void {
  runtimeSession.sendHostToolResult(
    toOmpHostToolErrorResult(
      request.id,
      `Host tool "${request.toolName}" was called before Paseo tools were registered`,
    ),
  );
}

export class OmpHostToolRouter {
  private readonly runtimeSession: OmpRuntimeSession;
  private readonly catalog?: PaseoToolCatalog;
  readonly bridge?: OmpMcpBridge;
  private readonly logger: Logger;
  private readonly pendingCalls = new Map<string, PendingOmpHostToolCall>();
  private readonly idleWaiters = new Set<() => void>();

  constructor(input: OmpHostToolRouterInput) {
    this.runtimeSession = input.runtimeSession;
    this.catalog = input.catalog;
    this.bridge = input.bridge;
    this.logger = input.logger;
  }

  async register(): Promise<string[]> {
    return await this.runtimeSession.setHostTools([
      ...(this.catalog ? serializeOmpHostTools(this.catalog) : []),
      ...(this.bridge?.definitions ?? []),
    ]);
  }

  handleCall(request: OmpRpcHostToolCallRequest): void {
    const entry: PendingOmpHostToolCall = {
      controller: new AbortController(),
      canceled: false,
    };
    this.pendingCalls.set(request.id, entry);
    void this.executeCall(request, entry).catch((error: unknown) => {
      this.logger.warn({ err: error, toolName: request.toolName }, "OMP host tool call failed");
    });
  }

  handleCancel(targetId: string): void {
    const pending = this.pendingCalls.get(targetId);
    if (!pending) {
      return;
    }
    pending.canceled = true;
    pending.controller.abort(new Error(`OMP host tool call ${targetId} cancelled`));
  }

  clear(): void {
    for (const pending of this.pendingCalls.values()) {
      pending.canceled = true;
      pending.controller.abort(new Error("OMP session closed"));
    }
    this.pendingCalls.clear();
    this.resolveIdleWaiters();
  }

  async close(): Promise<void> {
    this.clear();
    await this.bridge?.close();
  }

  waitForIdle(): Promise<void> {
    if (this.pendingCalls.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  private async executeCall(
    request: OmpRpcHostToolCallRequest,
    entry: PendingOmpHostToolCall,
  ): Promise<void> {
    try {
      const result = this.bridge?.tool(request.toolName)
        ? await this.bridge.execute(request.toolName, request.arguments, entry.controller.signal)
        : ((await this.catalog?.executeTool(request.toolName, request.arguments, {
            signal: entry.controller.signal,
            sendUpdate: (update) => {
              if (entry.canceled || entry.controller.signal.aborted) {
                return;
              }
              this.sendUpdate(request.id, update);
            },
          })) ?? {
            content: [{ type: "text", text: `Unknown host tool: ${request.toolName}` }],
            isError: true,
          });
      if (entry.canceled || entry.controller.signal.aborted) {
        return;
      }
      this.runtimeSession.sendHostToolResult(toOmpHostToolResult(request.id, result));
    } catch (error) {
      if (entry.canceled || entry.controller.signal.aborted) {
        return;
      }
      this.runtimeSession.sendHostToolResult(toOmpHostToolErrorResult(request.id, error));
    } finally {
      this.pendingCalls.delete(request.id);
      this.resolveIdleWaiters();
    }
  }

  private resolveIdleWaiters(): void {
    if (this.pendingCalls.size > 0) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  private sendUpdate(callId: string, result: PaseoToolResult): void {
    const update: OmpRpcHostToolUpdate = {
      type: "host_tool_update",
      id: callId,
      partialResult: toOmpAgentToolResult(addModelVisibleStructuredContent(result)),
    };
    this.runtimeSession.sendHostToolUpdate(update);
  }
}

function toOmpHostToolResult(id: string, result: PaseoToolResult): OmpRpcHostToolResult {
  const modelVisibleResult = addModelVisibleStructuredContent(result);
  const mappedResult = toOmpAgentToolResult(modelVisibleResult);
  return {
    type: "host_tool_result",
    id,
    result: mappedResult,
    ...(modelVisibleResult.isError !== undefined ? { isError: modelVisibleResult.isError } : {}),
  };
}

function toOmpHostToolErrorResult(id: string, error: unknown): OmpRpcHostToolResult {
  return {
    type: "host_tool_result",
    id,
    result: {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      details: {},
      isError: true,
    },
    isError: true,
  };
}

function toOmpAgentToolResult(result: PaseoToolResult): OmpAgentToolResult {
  const mapped: OmpAgentToolResult = {
    content: result.content.map((item) => ({ ...item })),
  };
  if (result.structuredContent !== undefined) {
    mapped.details = result.structuredContent;
  }
  if (result.isError !== undefined) {
    mapped.isError = result.isError;
  }
  return mapped;
}
