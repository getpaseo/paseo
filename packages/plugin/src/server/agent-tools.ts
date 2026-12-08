import type { PaseoApi } from "@getpaseo/client";
import type { z } from "zod";
import type { PluginHookAgent } from "./lifecycle.js";

export interface AgentToolContext {
  agent: PluginHookAgent;
  paseo: PaseoApi;
  signal: AbortSignal;
}

export interface AgentToolResult {
  text?: string;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface AgentToolDefinition {
  name: string;
  title?: string;
  description: string;
  /**
   * Keep this tool's definition in the agent's context from the start. Claude Code otherwise
   * defers MCP tools behind tool search, so the agent sees only the tool's name until it searches.
   * Providers that load every tool upfront ignore it.
   */
  alwaysLoad?: boolean;
  input: z.ZodType;
  execute(input: unknown, context: AgentToolContext): AgentToolResult | Promise<AgentToolResult>;
}

export function defineAgentTool<Input extends z.ZodType>(tool: {
  name: string;
  title?: string;
  description: string;
  alwaysLoad?: boolean;
  input: Input;
  execute(
    input: z.output<Input>,
    context: AgentToolContext,
  ): AgentToolResult | Promise<AgentToolResult>;
}): AgentToolDefinition {
  if (!/^[a-z][a-z0-9_]*$/.test(tool.name) || tool.name.length > 64) {
    throw new Error(`Invalid agent tool name: ${tool.name}`);
  }
  return tool;
}
