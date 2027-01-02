import type { AgentMessage } from "./agent-message.js";
import type {
  AgentAttachment,
  AgentOptionChoiceSchema,
  AgentOptionControlSchema,
  AgentOptionSelectControlSchema,
  AgentOptionToggleControlSchema,
  UserMessageAuthorSchema,
} from "./messages.js";
import type { ProviderInstanceSettingsSnapshot } from "./provider-config.js";
import type { ToolCallImageSchema } from "./raster-image.js";
import type { z } from "zod";

export type AgentProvider = string;

export interface AgentMetadata {
  [key: string]: unknown;
}

export type AgentProviderNotice =
  | { type: "info"; message: string }
  | { type: "warning"; message: string }
  | { type: "error"; message: string };

/**
 * Stdio-based MCP server (spawns a subprocess).
 */
export interface McpStdioServerConfig {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * HTTP-based MCP server.
 */
export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * SSE-based MCP server (Server-Sent Events over HTTP).
 */
export interface McpSseServerConfig {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * Canonical MCP server configuration.
 * Discriminated union by `type` field.
 * Each provider normalizes this to their expected format.
 */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig;

/**
 * Closed, ordered security tiers for MCP mode-ceiling checks (lowest to highest).
 * Separate from display `colorTier` and orthogonal to `isUnattended`.
 */
export const AGENT_MODE_PERMISSION_TIERS = ["planning", "safe", "moderate", "dangerous"] as const;

export type AgentModePermissionTier = (typeof AGENT_MODE_PERMISSION_TIERS)[number];

export interface AgentMode {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  colorTier?: string;
  isUnattended?: boolean;
}

export type ProviderStatus = "ready" | "loading" | "error" | "unavailable";

export interface AgentModelDefinition {
  provider: AgentProvider;
  id: string;
  aliases?: string[];
  isSelectable?: boolean;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
  contextWindowMaxTokens?: number;
  thinkingOptions?: AgentSelectOption[];
  defaultThinkingOptionId?: string;
  /** A previous-release model. Pickers fold it behind the current models; search still finds it. */
  legacy?: boolean;
}

export interface AgentSelectOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
}

export function normalizeAgentModelDefinition(model: AgentModelDefinition): AgentModelDefinition {
  const defaultThinkingOptionId =
    model.defaultThinkingOptionId ?? model.thinkingOptions?.find((option) => option.isDefault)?.id;
  if (!defaultThinkingOptionId || defaultThinkingOptionId === model.defaultThinkingOptionId) {
    return model;
  }
  return { ...model, defaultThinkingOptionId };
}

/** A provider addresses models by ID; repeated rows retain the first definition. */
export function normalizeAgentModelCatalog(models: AgentModelDefinition[]): AgentModelDefinition[] {
  const ids = new Set<string>();
  const unique = models.filter((model) => {
    if (ids.has(model.id)) return false;
    ids.add(model.id);
    return true;
  });
  return unique.length === models.length ? models : unique;
}

export interface ProviderSnapshotEntry {
  authentication?: { sourceId: string; credentialType?: string };
  provider: AgentProvider;
  status: ProviderStatus;
  enabled: boolean;
  source?: "builtin" | "custom";
  extends?: string;
  error?: string;
  models?: AgentModelDefinition[];
  modes?: AgentMode[];
  fetchedAt?: string;
  label?: string;
  description?: string;
  iconSvg?: string;
  /** The page that helps users set up and troubleshoot this provider. */
  docsUrl?: string;
  defaultModeId?: string | null;
  /** The provider can run a session behind an `agent.open.before` wrap. Absent means it cannot. */
  launchWrap?: boolean;
  /** User-picked model IDs, in display order. Pickers show these first and fold the rest. */
  shownModels?: string[];
  /**
   * Settings schema, non-secret values and secret presence for provider instances.
   * Absent when the provider declares no instance settings.
   */
  instanceSettings?: ProviderInstanceSettingsSnapshot;
  /** A line to paste into a terminal on the host to sign this instance in. Holds no secret. */
  signInCommand?: string;
  /** True only when the provider enforces tool-free agents (`toolPolicy.toolFree`). */
  supportsToolFree?: boolean;
}

export interface AgentFeatureToggle {
  type: "toggle";
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  value: boolean;
}

export interface AgentFeatureSelect {
  type: "select";
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  /** Desktop toolbar presentation; omitted means labeled. Mobile selectors stay labeled. */
  desktopTrigger?: "icon" | "label";
  value: string | null;
  options: AgentSelectOption[];
}

export type AgentFeature = AgentFeatureToggle | AgentFeatureSelect;

export type AgentOptionChoice = z.infer<typeof AgentOptionChoiceSchema>;

/** `key` is the top-level provider option key the control reads and writes. */
export type AgentOptionToggleControl = z.infer<typeof AgentOptionToggleControlSchema>;

/** `defaultValue` is the choice an unset option stands for. */
export type AgentOptionSelectControl = z.infer<typeof AgentOptionSelectControlSchema>;

/**
 * A provider's description of a composer control over one top-level option key.
 * The control carries no value: it is read from the agent's effective options.
 */
export type AgentOptionControl = z.infer<typeof AgentOptionControlSchema>;

export interface AgentCapabilityFlags {
  [capability: string]: boolean | undefined;
  supportsStreaming: boolean;
  supportsSessionPersistence: boolean;
  supportsSessionListing?: boolean;
  supportsDynamicModes: boolean;
  supportsMcpServers: boolean;
  supportsReasoningStream: boolean;
  supportsToolInvocations: boolean;
  supportsRewindConversation?: boolean;
  supportsRewindFiles?: boolean;
  supportsRewindBoth?: boolean;
}

export interface AgentPersistenceHandle {
  provider: AgentProvider;
  sessionId: string;
  /** Provider specific handle (Codex thread id, Claude resume token, etc). */
  nativeHandle?: string;
  metadata?: AgentMetadata;
}

export interface ImagePathsAttachment {
  type: "text";
  mimeType: "text/plain";
  contextKind: "image_paths";
  text: string;
}

export type AgentPromptContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | ImagePathsAttachment
  | AgentAttachment;

export type AgentPromptInput = string | AgentPromptContentBlock[];

export interface AgentRunOptions {
  outputSchema?: unknown;
  resumeFrom?: AgentPersistenceHandle;
  maxThinkingTokens?: number;
}

export interface AgentUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

export type AgentMetricTone = "default" | "ok" | "warning" | "danger";

/**
 * One provider-owned label/value row. The provider formats `value`; Paseo renders
 * it as given and never interprets it.
 */
export interface AgentMetric {
  label: string;
  value: string;
  tone?: AgentMetricTone;
}

export const TOOL_CALL_ICON_NAMES = [
  "wrench",
  "square_terminal",
  "eye",
  "pencil",
  "search",
  "bot",
  "sparkles",
  "brain",
  "mic_vocal",
] as const;

export type ToolCallIconName = (typeof TOOL_CALL_ICON_NAMES)[number];

export type ToolCallDetail =
  | {
      type: "shell";
      command: string;
      cwd?: string;
      output?: string;
      exitCode?: number | null;
    }
  | {
      type: "read";
      filePath: string;
      content?: string;
      offset?: number;
      limit?: number;
    }
  | {
      type: "edit";
      filePath: string;
      oldString?: string;
      newString?: string;
      unifiedDiff?: string;
    }
  | {
      type: "write";
      filePath: string;
      content?: string;
    }
  | {
      type: "search";
      query: string;
      toolName?: "search" | "grep" | "glob" | "web_search";
      content?: string;
      filePaths?: string[];
      webResults?: Array<{
        title: string;
        url: string;
      }>;
      annotations?: string[];
      numFiles?: number;
      numMatches?: number;
      durationMs?: number;
      durationSeconds?: number;
      truncated?: boolean;
      mode?: "content" | "files_with_matches" | "count";
    }
  | {
      type: "fetch";
      url: string;
      prompt?: string;
      result?: string;
      code?: number;
      codeText?: string;
      bytes?: number;
      durationMs?: number;
    }
  | {
      type: "worktree_setup";
      worktreePath: string;
      branchName: string;
      log: string;
      commands: Array<{
        index: number;
        command: string;
        cwd: string;
        log: string;
        status: "running" | "completed" | "failed";
        exitCode: number | null;
        durationMs?: number;
      }>;
      truncated?: boolean;
    }
  | {
      type: "sub_agent";
      subAgentType?: string;
      description?: string;
      childSessionId?: string;
      // COMPAT(subagent-log): added in v0.14.1, remove after 2027-04-30. Apps before v0.14.1
      // require `log`; every producer sends it empty and carries the same tag.
      log?: string;
      actions?: Array<{
        index: number;
        toolName: string;
        summary?: string;
      }>;
    }
  | {
      type: "plain_text";
      label?: string;
      text?: string;
      icon?: ToolCallIconName;
    }
  | {
      type: "plan";
      text: string;
    }
  | {
      type: "unknown";
      input: unknown;
      output: unknown;
    };

/** Host file path (workspace file or `$PASEO_HOME/paseo-attachments/<64-hex>.<ext>`) or `https://` URL. Never `data:` or `http://`. */
export type ToolCallImage = z.infer<typeof ToolCallImageSchema>;

interface ToolCallBase {
  /** Set when the row is a delivered agent message rather than a provider tool call. */
  agentMessage?: AgentMessage;
  [key: string]: unknown;
  type: "tool_call";
  callId: string;
  /** The provider's own name for the tool. */
  name: string;
  /** Set when the call is to an MCP tool. */
  mcp?: McpToolIdentity;
  detail: ToolCallDetail;
  images?: ToolCallImage[];
  metadata?: Record<string, unknown>;
}

type ToolCallRunningTimelineItem = ToolCallBase & {
  status: "running";
  error: null;
};

type ToolCallCompletedTimelineItem = ToolCallBase & {
  status: "completed";
  error: null;
};

type ToolCallFailedTimelineItem = ToolCallBase & {
  status: "failed";
  error: unknown;
};

type ToolCallCanceledTimelineItem = ToolCallBase & {
  status: "canceled";
  error: null;
};

export type ToolCallTimelineItem =
  | ToolCallRunningTimelineItem
  | ToolCallCompletedTimelineItem
  | ToolCallFailedTimelineItem
  | ToolCallCanceledTimelineItem;

export interface CompactionTimelineItem {
  [key: string]: unknown;
  type: "compaction";
  status: "loading" | "completed";
  trigger?: "auto" | "manual";
  preTokens?: number;
}

export interface PluginTimelineItem {
  type: "plugin";
  id: string;
  pluginId: string;
  kind: string;
  version: number;
  data: JsonValue;
}

export interface ProviderSwitchContextSummary {
  includedItems: number;
  truncated: boolean;
  charCount: number;
  budgetChars: number;
  omittedReasons?: string[];
}

export interface ProviderSwitchTimelineItem {
  type: "provider_switch";
  fromProvider: AgentProvider;
  toProvider: AgentProvider;
  fromModel?: string | null;
  toModel?: string | null;
  fromSessionId?: string | null;
  toSessionId?: string | null;
  context: ProviderSwitchContextSummary;
}

export interface AgentTaskItem {
  text: string;
  completed: boolean;
  id?: string;
  status?: "pending" | "in_progress" | "completed";
  activeForm?: string;
}

export interface UploadedImage {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  path: string;
}

export type UserMessageAuthor = z.infer<typeof UserMessageAuthorSchema>;

export type AgentTimelineItem =
  | {
      type: "user_message";
      text: string;
      messageId?: string;
      clientMessageId?: string;
      images?: UploadedImage[];
      /** The account that sent it, stamped by the daemon and never taken from a client. */
      author?: UserMessageAuthor;
    }
  | { type: "assistant_message"; text: string; messageId?: string }
  | { type: "reasoning"; text: string }
  | ToolCallTimelineItem
  | { type: "todo"; items: AgentTaskItem[] }
  | { type: "error"; message: string }
  | {
      type: "notification";
      level: "info" | "warning" | "error";
      message: string;
    }
  | CompactionTimelineItem
  | PluginTimelineItem
  | ProviderSwitchTimelineItem;

export type AgentStreamEvent =
  | { type: "thread_started"; sessionId: string; provider: AgentProvider }
  | { type: "turn_started"; provider: AgentProvider; turnId?: string }
  | {
      type: "turn_completed";
      provider: AgentProvider;
      usage?: AgentUsage;
      turnId?: string;
      metrics?: AgentMetric[];
      nextTurnPending?: boolean;
    }
  | { type: "usage_updated"; provider: AgentProvider; usage: AgentUsage; turnId?: string }
  | {
      type: "mode_changed";
      provider: AgentProvider;
      currentModeId: string | null;
      availableModes: AgentMode[];
    }
  | { type: "model_changed"; provider: AgentProvider; runtimeInfo: AgentRuntimeInfo }
  | {
      type: "thinking_option_changed";
      provider: AgentProvider;
      thinkingOptionId: string | null;
    }
  | {
      type: "turn_failed";
      provider: AgentProvider;
      error: string;
      code?: string;
      diagnostic?: string;
      turnId?: string;
    }
  | {
      type: "turn_canceled";
      provider: AgentProvider;
      reason: string;
      turnId?: string;
      nextTurnPending?: boolean;
    }
  | {
      type: "timeline";
      item: AgentTimelineItem;
      provider: AgentProvider;
      turnId?: string;
      timestamp?: string;
    }
  | {
      type: "permission_requested";
      provider: AgentProvider;
      request: AgentPermissionRequest;
      turnId?: string;
    }
  | {
      type: "permission_resolved";
      provider: AgentProvider;
      requestId: string;
      resolution: AgentPermissionResponse;
      turnId?: string;
    }
  | {
      type: "attention_required";
      provider: AgentProvider;
      reason: "finished" | "error" | "permission";
      timestamp: string;
    };

export function getAgentStreamEventTurnId(event: AgentStreamEvent): string | undefined {
  return "turnId" in event ? event.turnId : undefined;
}

export type AgentPermissionRequestKind = "tool" | "plan" | "question" | "mode" | "other";

export type AgentPermissionUpdate = AgentMetadata;

export interface AgentPermissionAction {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
}

export interface AgentPermissionRequest {
  id: string;
  provider: AgentProvider;
  name: string;
  /** Set when the request is for an MCP tool. */
  mcp?: McpToolIdentity;
  kind: AgentPermissionRequestKind;
  title?: string;
  description?: string;
  input?: AgentMetadata;
  detail?: ToolCallDetail;
  suggestions?: AgentPermissionUpdate[];
  actions?: AgentPermissionAction[];
  metadata?: AgentMetadata;
}

export type AgentPermissionResponse =
  | {
      behavior: "allow";
      selectedActionId?: string;
      updatedInput?: AgentMetadata;
      updatedPermissions?: AgentPermissionUpdate[];
    }
  | {
      behavior: "deny";
      selectedActionId?: string;
      message?: string;
      interrupt?: boolean;
    };

export interface AgentRunResult {
  sessionId: string;
  finalText: string;
  usage?: AgentUsage;
  timeline: AgentTimelineItem[];
  canceled?: boolean;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ProviderOptions = Record<string, unknown>;

/**
 * Which MCP server and tool a call goes to. Providers spell this differently in tool names, so each
 * one reads it at its own edge. `server` is the name the server is configured under.
 */
export interface McpToolIdentity {
  server: string;
  tool: string;
}

export interface McpToolRef extends McpToolIdentity {
  kind: "mcp";
}

/** A tool the provider reports without an MCP identity, by the provider's own name for it. */
export interface NativeToolRef {
  kind: "tool";
  name: string;
}

export type ToolRef = McpToolRef | NativeToolRef;

export type UnmatchedPermissionBehavior = "ask" | "deny";

/**
 * How the daemon answers the permission requests and questions an agent raises. It sits on top of
 * the provider's mode: it only decides requests the provider sends to the daemon.
 */
export interface ToolPolicy {
  /** Approved without asking anyone. */
  preapproved: ToolRef[];
  /** What happens to every other request. Defaults to "ask". */
  unmatched?: UnmatchedPermissionBehavior;
  /** What the agent is told when "deny" refuses a request. */
  denyMessage?: string;
  /**
   * Run the agent with no tools at all: no built-in, MCP, Paseo, plugin, or provider tools.
   * The daemon refuses the agent unless its provider enforces this before any tool can run.
   * Requires `server_info.features.toolFreeAgents`; `preapproved` must be empty.
   */
  toolFree?: true;
}

export interface AgentSessionConfig {
  provider: AgentProvider;
  cwd: string;
  /**
   * Provider-agnostic system/developer instruction string.
   * Mapped by each provider to its native instruction field.
   */
  systemPrompt?: string;
  modeId?: string;
  model?: string;
  thinkingOptionId?: string;
  /**
   * @deprecated COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
   * Folded into `providerOptions` at the daemon's edge; the daemon never reads it internally.
   */
  featureValues?: Record<string, unknown>;
  title?: string | null;
  providerOptions?: ProviderOptions;
  toolPolicy?: ToolPolicy;
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * Internal agents are hidden from listings and don't trigger notifications.
   * They are used for ephemeral system tasks like commit/PR generation.
   */
  internal?: boolean;
}

export interface AgentRuntimeInfo {
  provider: AgentProvider;
  sessionId: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
  extra?: AgentMetadata;
}
