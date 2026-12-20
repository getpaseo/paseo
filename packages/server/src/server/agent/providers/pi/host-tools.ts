import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { Logger } from "pino";

import {
  addModelVisibleStructuredContent,
  serializePaseoToolInputParameters,
  serializePaseoToolOutputSchema,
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
  outputSchema: Record<string, unknown>;
  attachImageContent?: boolean;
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
  readonly status: number;

  constructor(input: { status: number; message: string }) {
    super(input.message);
    this.status = input.status;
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

const PI_IMAGE_OUTPUT_TOOL_NAMES = new Set(["browser_screenshot"]);

const PI_IMAGE_BLOCK_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    type: { const: "image" },
    data: { type: "string" },
    mimeType: { type: "string" },
  },
  required: ["type", "data", "mimeType"],
  additionalProperties: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withImageProperty(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  return {
    ...schema,
    properties: {
      ...properties,
      image: PI_IMAGE_BLOCK_JSON_SCHEMA,
    },
  };
}

function hasOkDiscriminator(variants: readonly unknown[]): boolean {
  return variants.some(
    (variant) =>
      isRecord(variant) &&
      isRecord(variant.properties) &&
      isRecord(variant.properties.ok) &&
      "const" in variant.properties.ok,
  );
}

function resolveUnionKey(schema: Record<string, unknown>): "oneOf" | "anyOf" | null {
  if (Array.isArray(schema.oneOf)) {
    return "oneOf";
  }
  if (Array.isArray(schema.anyOf)) {
    return "anyOf";
  }
  return null;
}

function withPiImageOutputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const branchKey = resolveUnionKey(schema);
  if (branchKey) {
    const variants = schema[branchKey] as unknown[];
    const discriminateOk = hasOkDiscriminator(variants);
    return {
      ...schema,
      [branchKey]: variants.map((variant) => {
        if (!isRecord(variant)) {
          return variant;
        }
        if (
          discriminateOk &&
          !(
            isRecord(variant.properties) &&
            isRecord(variant.properties.ok) &&
            variant.properties.ok.const === true
          )
        ) {
          return variant;
        }
        return withImageProperty(variant);
      }),
    };
  }
  return withImageProperty(schema);
}

export function serializePiPaseoTools(catalog: PaseoToolCatalog): PiSerializedPaseoTool[] {
  return [...catalog.tools.values()].map((tool) => {
    const serializedOutputSchema = serializePaseoToolOutputSchema(tool);
    // Pi's bridge attaches content image blocks onto structuredContent.image for eligible tools
    // so codemode scripts can pass screenshots to image() while keeping MCP results metadata-only.
    const attachImageContent =
      serializedOutputSchema !== undefined && PI_IMAGE_OUTPUT_TOOL_NAMES.has(tool.name);
    const serialized: PiSerializedPaseoTool = {
      name: tool.name,
      label: tool.title ?? tool.name,
      description: tool.description,
      parameters: normalizePiToolParameters(serializePaseoToolInputParameters(tool)),
      // Empty JSON Schema `{}` renders as `Promise<unknown>` in Pi codemode so schema-less plugin
      // tools resolve to `structuredContent` when present and fall back to text when absent.
      outputSchema: attachImageContent
        ? withPiImageOutputSchema(serializedOutputSchema)
        : (serializedOutputSchema ?? {}),
      exposure: DIRECT_PASEO_TOOL_NAMES.has(tool.name) ? "direct" : "deferred",
    };
    if (attachImageContent) {
      serialized.attachImageContent = true;
    }
    return serialized;
  });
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

  static async start(input: {
    catalog: PaseoToolCatalog;
    logger: Logger;
  }): Promise<PiPaseoToolBridge> {
    const { catalog, logger } = input;
    const childLogger = logger.child({ module: "agent", component: "pi-tool-bridge" });
    const token = randomBytes(32).toString("hex");
    const tools = serializePiPaseoTools(catalog);
    let bridge: PiPaseoToolBridge | null = null;
    const server = createServer((request, response) => {
      if (!bridge) {
        sendJson({ response, status: 503, body: { error: "Bridge is starting" } });
        return;
      }
      void bridge.route({ request, response });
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

  private async route(input: {
    request: IncomingMessage;
    response: ServerResponse;
  }): Promise<void> {
    const { request, response } = input;
    try {
      if (this.closed) {
        sendJson({ response, status: 503, body: { error: "Bridge closed" } });
        return;
      }
      if (
        !hasValidBearerToken({
          header: request.headers.authorization,
          expectedToken: this.token,
        })
      ) {
        sendJson({ response, status: 401, body: { error: "Unauthorized" } });
        return;
      }
      await this.dispatch({ request, response });
    } catch (error) {
      if (this.closed || response.destroyed || response.writableEnded) {
        return;
      }
      this.logger.warn({ err: error }, "Pi tool bridge request failed");
      sendFailure({ response, error });
    }
  }

  private async dispatch(input: {
    request: IncomingMessage;
    response: ServerResponse;
  }): Promise<void> {
    const { request, response } = input;
    const url = new URL(request.url ?? "/", this.baseUrl);
    const match = /^\/tools\/([^/]+)$/.exec(url.pathname);
    if (request.method !== "POST" || !match) {
      sendJson({ response, status: 404, body: { error: "Not found" } });
      return;
    }

    let toolName: string;
    try {
      toolName = decodeURIComponent(match[1]);
    } catch {
      throw new PiToolBridgeClientError({ status: 400, message: "Invalid tool name encoding" });
    }

    if (!this.catalog.getTool(toolName)) {
      throw new PiToolBridgeClientError({
        status: 404,
        message: `Paseo tool not found: ${toolName}`,
      });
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
      sendJson({ response, status: 200, body: addModelVisibleStructuredContent(result) });
    } finally {
      response.off("close", onResponseClose);
      this.pendingControllers.delete(controller);
    }
  }
}

export async function startPiPaseoToolBridge(input: {
  catalog: PaseoToolCatalog | undefined;
  logger: Logger;
}): Promise<PiPaseoToolBridge | null> {
  if (!input.catalog || input.catalog.tools.size === 0) {
    return null;
  }
  return await PiPaseoToolBridge.start({ catalog: input.catalog, logger: input.logger });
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

  function parsePaseoBridgeSuccessPayload(payload, toolName) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Malformed response from Paseo tool bridge for tool " + toolName);
    }
    if (!Array.isArray(payload.content)) {
      throw new Error("Missing content array from Paseo tool bridge for tool " + toolName);
    }
    return payload;
  }

  function withPiImageStructuredContent(structuredContent, content) {
    if (
      !structuredContent ||
      typeof structuredContent !== "object" ||
      Array.isArray(structuredContent) ||
      structuredContent.image !== undefined
    ) {
      return structuredContent;
    }
    const imagePart = content.find((part) => part && part.type === "image");
    if (!imagePart) {
      return structuredContent;
    }
    return {
      ...structuredContent,
      image: imagePart,
    };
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
        outputSchema: tool.outputSchema,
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
          if (!response.ok) {
            const errorPayload = await response.json().catch(() => null);
            throw new Error(formatPaseoBridgeError(errorPayload, response.status));
          }
          let rawPayload;
          try {
            rawPayload = await response.json();
          } catch {
            throw new Error("Invalid JSON response from Paseo tool bridge for tool " + tool.name);
          }
          const payload = parsePaseoBridgeSuccessPayload(rawPayload, tool.name);
          const isError = payload.isError === true;
          const content = normalizePaseoToolContent(
            payload.content,
            payload.structuredContent,
            tool.name,
            isError,
          );
          return {
            content,
            details: { server: "paseo", tool: tool.name },
            // Pi codemode's toScriptValue() checks tool.outputSchema && structuredContent !== undefined
            // before isError, so omit structuredContent on error results so failed calls reject cleanly.
            ...(!isError && payload.structuredContent !== undefined
              ? {
                  structuredContent: tool.attachImageContent
                    ? withPiImageStructuredContent(payload.structuredContent, content)
                    : payload.structuredContent,
                }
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
          "Paseo host tools (namespace \`" +
          paseoToolsConfig.namespace.name +
          "\`: " +
          paseoToolsConfig.namespace.description +
          ") are available on demand via \`tool_search\`.";
      } else {
        delete sections.paseo_tools;
      }
      return undefined;
    });
  }
`.trim();
}

function hasValidBearerToken(input: {
  header: string | undefined;
  expectedToken: string;
}): boolean {
  const { header, expectedToken } = input;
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
      throw new PiToolBridgeClientError({
        status: 413,
        message: "Pi tool bridge request body is too large",
      });
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new PiToolBridgeClientError({ status: 400, message: "Malformed JSON request body" });
  }
}

function sendFailure(input: { response: ServerResponse; error: unknown }): void {
  const { response, error } = input;
  const failure = error instanceof Error ? error : new Error(String(error));
  if (response.headersSent) {
    response.destroy(failure);
    return;
  }
  if (error instanceof PiToolBridgeClientError) {
    sendJson({ response, status: error.status, body: { error: error.message } });
    return;
  }
  if (error instanceof PaseoToolInputError) {
    sendJson({
      response,
      status: error.status,
      body: error.issues
        ? { error: "Invalid tool input", issues: error.issues }
        : { error: error.message },
    });
    return;
  }
  sendJson({ response, status: 500, body: { error: failure.message } });
}

function sendJson(input: { response: ServerResponse; status: number; body: unknown }): void {
  input.response.writeHead(input.status, { "Content-Type": "application/json" });
  input.response.end(JSON.stringify(input.body));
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
