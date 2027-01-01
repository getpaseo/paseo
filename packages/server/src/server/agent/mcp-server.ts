import type {
  CallToolResult,
  McpServer,
  ServerContext,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";

import { addModelVisibleStructuredContent } from "./tools/paseo-tool-serialization.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./tools/paseo-tools.js";
import type { PaseoToolCatalog, PaseoToolResult } from "./tools/types.js";
import { normalizeStringifiedObjectInput } from "./tools/stringified-object-input.js";
import { z } from "zod";

export type AgentMcpServerOptions = PaseoToolHostDependencies;

type McpToolContext = ServerContext;

function toMcpToolResult(result: PaseoToolResult): CallToolResult {
  const modelVisibleResult = addModelVisibleStructuredContent(result);
  return {
    content: modelVisibleResult.content as CallToolResult["content"],
    ...(modelVisibleResult.structuredContent !== undefined
      ? {
          structuredContent:
            modelVisibleResult.structuredContent as CallToolResult["structuredContent"],
        }
      : {}),
    ...(modelVisibleResult.isError !== undefined ? { isError: modelVisibleResult.isError } : {}),
  };
}

function createProgressNotifier(context?: McpToolContext): (() => void) | undefined {
  const progressToken = context?.mcpReq?._meta?.progressToken;
  if (progressToken === undefined) {
    return undefined;
  }
  let progress = 0;
  return () => {
    progress += 1;
    void context!.mcpReq
      .notify({ method: "notifications/progress", params: { progressToken, progress } })
      .catch(() => {});
  };
}

export async function createAgentMcpServer(options: AgentMcpServerOptions): Promise<McpServer> {
  return createPaseoMcpServer(await createPaseoToolCatalog(options), {
    name: "agent-mcp",
    version: "2.0.0",
  });
}

/** An MCP server that serves exactly the tools in `catalog`, even when it has none. */
export async function createPaseoMcpServer(
  catalog: PaseoToolCatalog,
  info: { name: string; version: string },
): Promise<McpServer> {
  const { McpServer } = await import("@modelcontextprotocol/server");
  // Declaring the capability up front keeps tools/list answering with an empty list.
  const server = new McpServer(info, { capabilities: { tools: {} } });

  for (const tool of catalog.tools.values()) {
    const rawSchema = tool.inputSchema;
    let schema: z.ZodType | undefined;
    if (rawSchema) {
      schema = rawSchema instanceof z.ZodType ? rawSchema : z.object(rawSchema as z.ZodRawShape);
    }
    const inputSchema = schema
      ? (new Proxy(schema, {
          get(target, property, receiver) {
            if (property === "~standard") {
              return {
                ...target["~standard"],
                validate: (input: unknown) =>
                  target["~standard"].validate(normalizeStringifiedObjectInput(target, input)),
              };
            }
            return Reflect.get(target, property, receiver);
          },
        }) as StandardSchemaWithJSON)
      : undefined;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // Paseo declares tool schemas through the `zod` root entry; the SDK types
        // its input schema through the `zod/v4` core entry. Both are the same zod
        // runtime, but the two entry points carry distinct type identities, so a
        // single narrowing cast is required at this boundary.
        inputSchema,
      },
      async (args: unknown, context?: McpToolContext) =>
        toMcpToolResult(
          await catalog.executeTool(tool.name, args, {
            signal: context?.mcpReq?.signal,
            notifyProgress: createProgressNotifier(context),
          }),
        ),
    );
  }

  return server;
}
