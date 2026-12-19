import type { z } from "zod";
import type { AgentProfile, BuiltInToolGroup, DaemonPermission } from "@getpaseo/protocol/messages";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";

/**
 * `bots` and `voice` are internal like `botMemory`/`botSession`: they are not
 * `BUILTIN_TOOL_GROUPS` members, so the daemon never hands them out wholesale.
 * `botMemory` holds the Bot project-memory tools, `botSession` the in-chat Bot
 * SOP proposal tool; `applyBotToolGroupsPolicy` admits them per active Bot.
 */
export type PaseoToolGroup =
  | BuiltInToolGroup
  | "voice"
  | "bots"
  | "botMemory"
  | "botSession"
  | "plugin";
export type PaseoToolScope = "agent" | "top-level" | "both";

export class PaseoToolInputError extends Error {
  readonly status = 400;

  constructor(
    message: string,
    readonly issues?: z.ZodError["issues"],
  ) {
    super(message);
    this.name = "PaseoToolInputError";
  }
}

export interface PaseoToolExecutionContext {
  signal?: AbortSignal;
  sendUpdate?: (update: PaseoToolResult) => void;
  /** Tells the caller the tool is still working. Absent when the caller did not ask for progress. */
  notifyProgress?: () => void;
}

export interface PaseoToolResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface PaseoToolConfig {
  title?: string;
  description?: string;
  inputSchema?: z.ZodRawShape | z.ZodType;
  outputSchema?: z.ZodRawShape;
}

export interface PaseoToolDefinition extends PaseoToolConfig {
  name: string;
  description: string;
  group: PaseoToolGroup;
  scope: PaseoToolScope;
  permission: DaemonPermission;
  handler: (input: unknown, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>;
}

export interface PaseoToolCatalog {
  tools: ReadonlyMap<string, PaseoToolDefinition>;
  getTool(name: string): PaseoToolDefinition | undefined;
  executeTool(
    name: string,
    input: unknown,
    context?: PaseoToolExecutionContext,
  ): Promise<PaseoToolResult>;
}

export interface PaseoToolRuntimeContext {
  callerAgentId?: string;
  /** The Bot resolved for a new session before that agent is registered. */
  callerBotProfile?: AgentProfile;
  paseoToolPolicy?: ProviderPaseoToolsPolicy;
  enableVoiceTools?: boolean;
  voiceOnly?: boolean;
}

export type PaseoToolCatalogFactory = (
  context: PaseoToolRuntimeContext,
) => PaseoToolCatalog | Promise<PaseoToolCatalog>;
