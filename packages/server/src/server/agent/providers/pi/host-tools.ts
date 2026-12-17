import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { Logger } from "pino";

import {
  addModelVisibleStructuredContent,
  serializePaseoToolInputParameters,
} from "../../tools/paseo-tool-serialization.js";
import { PaseoToolInputError, type PaseoToolCatalog } from "../../tools/types.js";

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DIRECT_PASEO_TOOL_NAMES = new Set(["speak"]);

export const PI_PASEO_TOOL_NAMESPACE = {
  name: "paseo",
  description: "Paseo agents, workspaces, terminals, schedules, browser, and host tools",
} as const;

export interface PiSerializedPaseoTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  exposure: "direct" | "deferred";
}

export interface PiPaseoToolExtensionConfig {
  baseUrl: string;
  token: string;
  namespace: {
    name: string;
    description: string;
  };
  tools: readonly PiSerializedPaseoTool[];
}

class PiToolBridgeClientError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PiToolBridgeClientError";
  }
}

function normalizePiToolParameters(schema: Record<string, unknown>): Record<string, unknown> {
  return {
    ...schema,
    type: schema.type ?? "object",
    ...(schema.properties === undefined ? { properties: {} } : {}),
  };
}

export function serializePiPaseoTools(catalog: PaseoToolCatalog): PiSerializedPaseoTool[] {
  return [...catalog.tools.values()].map((tool) => ({
    name: tool.name,
    label: tool.title ?? tool.name,
    description: tool.description,
    parameters: normalizePiToolParameters(serializePaseoToolInputParameters(tool)),
    exposure: DIRECT_PASEO_TOOL_NAMES.has(tool.name) ? "direct" : "deferred",
  }));
}

/**
 * Per-session localhost HTTP bridge that executes Paseo's native tool catalog for one Pi process.
 * Bound to 127.0.0.1 on an ephemeral port with a per-session random bearer token.
 */
export class PiPaseoToolBridge {
  readonly extensionConfig: PiPaseoToolExtensionConfig;
  readonly toolNames: ReadonlySet<string>;

  private readonly catalog: PaseoToolCatalog;
  private readonly logger: Logger;
  private readonly token: string;
  private readonly server: Server;
  private readonly baseUrl: string;
  private readonly pendingControllers = new Set<AbortController>();
  private closed = false;
  private closePromise: Promise<void> | null = null;

  private constructor(input: {
    catalog: PaseoToolCatalog;
    tools: readonly PiSerializedPaseoTool[];
    logger: Logger;
    token: string;
    server: Server;
    baseUrl: string;
  }) {
    this.catalog = input.catalog;
    this.logger = input.logger;
    this.token = input.token;
    this.server = input.server;
    this.baseUrl = input.baseUrl;
    this.toolNames = new Set(input.tools.map((tool) => tool.name));
    this.extensionConfig = {
      baseUrl: input.baseUrl,
      token: input.token,
      namespace: { ...PI_PASEO_TOOL_NAMESPACE },
      tools: input.tools,
    };
  }

  static async start(catalog: PaseoToolCatalog, logger: Logger): Promise<PiPaseoToolBridge> {
    const childLogger = logger.child({ module: "agent", component: "pi-tool-bridge" });
    const token = randomBytes(32).toString("hex");
    const tools = serializePiPaseoTools(catalog);
    let bridge: PiPaseoToolBridge | null = null;
    const server = createServer((request, response) => {
      if (!bridge) {
        sendJson(response, 503, { error: "Bridge is starting" });
        return;
      }
      void bridge.route(request, response);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      await closeServer(server);
      throw new Error("Pi tool bridge did not expose a TCP address");
    }

    bridge = new PiPaseoToolBridge({
      catalog,
      tools,
      logger: childLogger,
      token,
      server,
      baseUrl: `http://127.0.0.1:${address.port}`,
    });
    return bridge;
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    for (const controller of this.pendingControllers) {
      controller.abort(new Error("Pi session closed"));
    }
    this.pendingControllers.clear();
    this.closePromise = closeServer(this.server);
    return this.closePromise;
  }

  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (this.closed) {
        sendJson(response, 503, { error: "Bridge closed" });
        return;
      }
      if (!hasValidBearerToken(request.headers.authorization, this.token)) {
        sendJson(response, 401, { error: "Unauthorized" });
        return;
      }
      await this.dispatch(request, response);
    } catch (error) {
      if (this.closed || response.destroyed || response.writableEnded) {
        return;
      }
      this.logger.warn({ err: error }, "Pi tool bridge request failed");
      sendFailure(response, error);
    }
  }

  private async dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.baseUrl);
    const match = /^\/tools\/([^/]+)$/.exec(url.pathname);
    if (request.method !== "POST" || !match) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }

    let toolName: string;
    try {
      toolName = decodeURIComponent(match[1]);
    } catch {
      throw new PiToolBridgeClientError(400, "Invalid tool name encoding");
    }

    if (!this.catalog.getTool(toolName)) {
      throw new PiToolBridgeClientError(404, `Paseo tool not found: ${toolName}`);
    }

    const body = await readJsonBody(request);
    const controller = new AbortController();
    this.pendingControllers.add(controller);
    const onResponseClose = () => {
      if (!response.writableFinished) {
        controller.abort(new Error("Pi tool request was aborted"));
      }
    };
    response.once("close", onResponseClose);

    try {
      const result = await this.catalog.executeTool(toolName, body, {
        signal: controller.signal,
      });
      if (
        this.closed ||
        controller.signal.aborted ||
        response.destroyed ||
        response.writableEnded
      ) {
        return;
      }
      sendJson(response, 200, addModelVisibleStructuredContent(result));
    } finally {
      response.off("close", onResponseClose);
      this.pendingControllers.delete(controller);
    }
  }
}

export async function startPiPaseoToolBridge(
  catalog: PaseoToolCatalog | undefined,
  logger: Logger,
): Promise<PiPaseoToolBridge | null> {
  if (!catalog || catalog.tools.size === 0) {
    return null;
  }
  return await PiPaseoToolBridge.start(catalog, logger);
}

/**
 * Generates the JS body embedded into Pi's generated `paseo-integration.mjs` extension to register
 * Paseo tools natively via `pi.registerTool(...)` with zero-bloat deferred exposure and automatic
 * discovery fallback (`tool_search` -> `codemode` -> direct activation).
 */
export function renderPiPaseoToolsExtensionBridge(config: PiPaseoToolExtensionConfig): string {
  const serializedConfig = JSON.stringify(config);
  return `
  const paseoToolsConfig = ${serializedConfig};
  const paseoDirectToolNames = [];
  const paseoDeferredToolNames = [];

  function formatPaseoBridgeError(payload, status) {
    const detail = Array.isArray(payload?.issues)
      ? payload.issues
          .map((issue) => {
            const issuePath =
              Array.isArray(issue?.path) && issue.path.length > 0 ? issue.path.join(".") : "input";
            return issuePath + ": " + (issue?.message ?? "Invalid value");
          })
          .join("; ")
      : "";
    const message =
      typeof payload?.error === "string" && payload.error.length > 0
        ? payload.error
        : "Paseo tool bridge failed: " + status;
    return detail ? message + ": " + detail : message;
  }

  function normalizePaseoToolContent(content, structuredContent, toolName, isError) {
    const items = [];
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") {
          continue;
        }
        if (part.type === "text" && typeof part.text === "string") {
          items.push({ type: "text", text: part.text });
        } else if (
          part.type === "image" &&
          typeof part.data === "string" &&
          typeof part.mimeType === "string"
        ) {
          items.push({ type: "image", data: part.data, mimeType: part.mimeType });
        } else {
          items.push({ type: "text", text: JSON.stringify(part) });
        }
      }
    }
    if (items.length === 0 && structuredContent !== undefined) {
      items.push({ type: "text", text: JSON.stringify(structuredContent) });
    }
    if (items.length === 0 && isError) {
      items.push({ type: "text", text: "Paseo tool " + toolName + " returned an error" });
    }
    return items;
  }

  if (typeof pi.registerTool === "function") {
    for (const tool of paseoToolsConfig.tools) {
      if (tool.exposure === "direct") {
        paseoDirectToolNames.push(tool.name);
      } else {
        paseoDeferredToolNames.push(tool.name);
      }
      pi.registerTool({
        name: tool.name,
        label: tool.label,
        description: tool.description,
        parameters: tool.parameters,
        exposure: tool.exposure,
        ...(tool.exposure === "deferred" ? { namespace: paseoToolsConfig.namespace } : {}),
        async execute(_toolCallId, params, signal) {
          const response = await fetch(
            paseoToolsConfig.baseUrl + "/tools/" + encodeURIComponent(tool.name),
            {
              method: "POST",
              headers: {
                Authorization: "Bearer " + paseoToolsConfig.token,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(params ?? {}),
              signal,
            },
          );
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw new Error(formatPaseoBridgeError(payload, response.status));
          }
          const isError = payload?.isError === true;
          return {
            content: normalizePaseoToolContent(
              payload?.content,
              payload?.structuredContent,
              tool.name,
              isError,
            ),
            details: { server: "paseo", tool: tool.name },
            ...(payload?.structuredContent !== undefined
              ? { structuredContent: payload.structuredContent }
              : {}),
            ...(isError ? { isError: true } : {}),
          };
        },
      });
    }
  }

  function ensurePaseoToolsReachable() {
    if (
      typeof pi.getAllTools !== "function" ||
      typeof pi.getActiveTools !== "function" ||
      typeof pi.setActiveTools !== "function"
    ) {
      return;
    }
    const active = pi.getActiveTools();
    const toActivate = [];
    for (const name of paseoDirectToolNames) {
      if (!active.includes(name)) {
        toActivate.push(name);
      }
    }
    if (paseoDeferredToolNames.length > 0) {
      const allTools = pi.getAllTools();
      const hasReachingTool = (name) =>
        allTools.some((tool) => tool.name === name && typeof tool.reachesTools === "function");
      if (hasReachingTool("tool_search")) {
        if (!active.includes("tool_search")) {
          toActivate.push("tool_search");
        }
      } else if (hasReachingTool("codemode")) {
        if (!active.includes("codemode")) {
          toActivate.push("codemode");
        }
      } else {
        for (const name of paseoDeferredToolNames) {
          if (!active.includes(name)) {
            toActivate.push(name);
          }
        }
      }
    }
    if (toActivate.length > 0) {
      pi.setActiveTools([...active, ...toActivate]);
    }
  }

  pi.on("session_start", async () => {
    ensurePaseoToolsReachable();
  });

  if (paseoDeferredToolNames.length > 0) {
    pi.on("before_agent_start", async (event) => {
      const sections = event.systemPromptOptions?.sections;
      if (!sections || typeof pi.getActiveTools !== "function") {
        return undefined;
      }
      const active = pi.getActiveTools();
      if (active.includes("tool_search")) {
        sections.paseo_tools =
          "Paseo host tools (namespace \`paseo\`: agents, workspaces, terminals, schedules, browser, and host tools) are available on demand via \`tool_search\`.";
      } else {
        delete sections.paseo_tools;
      }
      return undefined;
    });
  }
`.trim();
}

function hasValidBearerToken(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith("Bearer ")) {
    return false;
  }
  const provided = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      throw new PiToolBridgeClientError(413, "Pi tool bridge request body is too large");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new PiToolBridgeClientError(400, "Malformed JSON request body");
  }
}

function sendFailure(response: ServerResponse, error: unknown): void {
  const failure = error instanceof Error ? error : new Error(String(error));
  if (response.headersSent) {
    response.destroy(failure);
    return;
  }
  if (error instanceof PiToolBridgeClientError) {
    sendJson(response, error.status, { error: error.message });
    return;
  }
  if (error instanceof PaseoToolInputError) {
    sendJson(
      response,
      error.status,
      error.issues
        ? { error: "Invalid tool input", issues: error.issues }
        : { error: error.message },
    );
    return;
  }
  sendJson(response, 500, { error: failure.message });
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
    // Pi's fetch uses HTTP/1.1 keep-alive; drop idle/active sockets so session teardown never stalls.
    server.closeAllConnections?.();
  });
}
