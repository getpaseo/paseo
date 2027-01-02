import {
  AGENT_MODE_PERMISSION_TIERS,
  type AgentModePermissionTier,
  type JsonValue,
  type McpToolIdentity,
  type ToolCallImage,
} from "@getpaseo/protocol/agent-types";
import { z, type ZodType } from "zod";
import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { safeParseSkippingUnknownVariants } from "@getpaseo/protocol/validation/unknown-variants";
import { ToolCallImageSchema } from "@getpaseo/protocol/raster-image";
import type { PluginAttachments, SavePluginImageInput, SavedPluginImage } from "./attachments.js";

export type {
  McpToolIdentity,
  PluginAttachments,
  ProviderConfigField,
  SavePluginImageInput,
  SavedPluginImage,
  ToolCallImage,
};

export const PROVIDER_PROTOCOL_VERSION = 1 as const;

export const PROVIDER_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.output_schema",
  "prompt.steer",
  "session.can_stop_runtime",
  "session.archive",
  "session.configure",
  "session.launch_wrap",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.revert.both",
  "session.revert.conversation",
  "session.revert.files",
  "session.subsession",
  "session.subsession.lifecycle",
  "session.unarchive",
  "permission",
  "permission.tool_policy",
  "request.cancel",
  "timeline.plugin",
] as const;

export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];

export const PROVIDER_SUBSESSION_STATUSES = ["running", "completed", "failed", "canceled"] as const;

export type ProviderSubsessionStatus = (typeof PROVIDER_SUBSESSION_STATUSES)[number];

export const ProviderCatalogRefreshModeSchema = z.enum(["background", "on_demand"]);

export type ProviderCatalogRefreshMode = z.infer<typeof ProviderCatalogRefreshModeSchema>;

export const ProviderClientInfoSchema = z
  .object({
    name: z.string().min(1),
    title: z.string().min(1).optional(),
    version: z.string().min(1),
  })
  .strip();

export type ProviderClientInfo = z.infer<typeof ProviderClientInfoSchema>;

interface ProviderRegistrationBase {
  /** Activate only while agents.providers contains this provider ID, independently of enabled. */
  requiresConfiguration?: boolean;
  /**
   * How Paseo refreshes this provider's model/mode catalog:
   * - `"background"`: refreshes passively on open and on the background timer (default for direct providers).
   * - `"on_demand"`: discovers once when uncached or when the binary changes, caches on disk across restarts, and skips the background timer (default for ACP providers).
   */
  catalogRefresh?: ProviderCatalogRefreshMode;
  authentication?: { sourceId: string; credentialType?: string };
  /** Equal keys share discovery within this provider. Include effective configuration and execution environment. */
  getCatalogCacheKey?(options: ProviderCatalogOptions): Promise<string | undefined>;
  /**
   * Sessions can run behind an `agent.open.before` wrap: the connection offers `session.launch_wrap`
   * and spawns each session as `[...config.wrap, command, ...args]`. Paseo publishes it on the
   * provider snapshot before the first connection.
   */
  launchWrap?: boolean;
  status?(request: ProviderStatusRequest): Promise<ProviderStatus>;
  id: string;
  label: string;
  description?: string;
  /** Plugin-directory-relative path to a self-contained SVG file. */
  icon?: string;
  /** http(s) page that helps users set up and troubleshoot the provider. Paseo opens it. */
  docsUrl?: string;
  /** How users install the provider's CLI and which version they run. Every member is optional. */
  installation?: ProviderInstallation;
  connect(request: ProviderConnectRequest): Promise<ProviderConnection>;
}

/** Default executable and arguments; the daemon resolves overrides before status/connect. */
type ProviderLaunchCommand = readonly [string, ...string[]];

export type ProviderRegistration = ProviderRegistrationBase &
  (
    | { command?: ProviderLaunchCommand; instance?: undefined }
    | {
        /** Instances add their arguments to this command, so a provider with instances declares one. */
        command: ProviderLaunchCommand;
        /**
         * Make this provider configurable per instance. Users can add more instances of it, each
         * with its own settings, secrets and (when it opts in) directory.
         */
        instance: ProviderInstanceHooks;
      }
  );

export interface ResolvedDirectoryField {
  readonly mode: "managed" | "custom";
  readonly path: string;
}

/** What Paseo hands every instance hook. One instance is one configured copy of a provider. */
export interface ProviderInstanceContext<S = Record<string, JsonValue>> {
  /** The ID the user's configuration gives this instance. */
  readonly id: string;
  /** The ID of the registered provider this instance extends. */
  readonly baseProvider: string;
  /** Absolute paths by field. Managed fields share one private directory until instance deletion,
   * even across mode changes. Custom paths belong to the user. Unset fields use CLI defaults. */
  readonly directories: Readonly<Record<string, ResolvedDirectoryField | undefined>>;
  /** Non-secret values, already validated by `instanceSettings.schema`. */
  readonly settings: S;
  /**
   * Stored secrets by field key. Only `secret` fields appear here, and only the ones that are
   * visible and set, so check a key before using it.
   */
  readonly secrets: Readonly<Record<string, string | undefined>>;
  /** The environment the user configured explicitly for this instance. It wins over `resolveInstance`. */
  readonly env: Readonly<Record<string, string>>;
}

/** How one instance launches, layered over the daemon's environment. */
export interface ResolvedProviderInstance {
  /** Added to the environment. The user's explicit `env` still wins. */
  env?: Readonly<Record<string, string>>;
  /** Removed from the environment first, so an ambient login cannot leak into this instance. */
  unsetEnv?: readonly string[];
  /** Arguments added to the provider's launch command. */
  args?: readonly string[];
}

export interface ProviderInstanceHooks<
  S extends Record<string, JsonValue> = Record<string, JsonValue>,
> {
  /** The settings users can edit. Secret fields are stored apart from the configuration. */
  instanceSettings?: {
    fields: readonly ProviderConfigField[];
    schema: ZodType<S>;
  };
  /**
   * Decide how the instance launches. Runs lazily, once per configuration. A required, visible
   * `secret` field with no stored value stops the launch before this runs.
   */
  resolveInstance?(
    ctx: ProviderInstanceContext<S>,
  ): Promise<ResolvedProviderInstance> | ResolvedProviderInstance;
  /**
   * Create whatever the instance needs on disk. Runs after `resolveInstance`, before first use.
   * Write no secrets here: clearing a key does not run this again, so a written copy would stay.
   * Hand secrets to the launch through the `env` that `resolveInstance` returns.
   */
  prepareInstance?(ctx: ProviderInstanceContext<S>): Promise<void>;
  /**
   * managedDirPath identifies the folder Paseo owns, even after switching to Default or Custom.
   * Remove what the instance left outside its managed directory. Paseo then removes the directory and
   * secrets. It runs even when the instance can no longer launch, such as after its key was
   * cleared; `resolved` is then empty.
   */
  cleanupInstance?(
    ctx: ProviderInstanceContext<S> & { readonly managedDirPath?: string },
    resolved: ResolvedProviderInstance,
  ): Promise<void>;
  /**
   * The command a user runs in a terminal to sign this instance in. Leading `NAME=value` entries
   * set its environment. Paseo shows it as one line to copy, and shows nothing when the command
   * contains a secret.
   */
  signInCommand?(
    ctx: ProviderInstanceContext<S>,
    resolved: ResolvedProviderInstance,
  ): Promise<readonly string[] | undefined> | readonly string[] | undefined;
}

export interface ProviderInstallation {
  /** http(s) page that explains how to install the provider. Paseo opens it; it never installs. */
  installUrl?: string;
  /** http(s) page that explains how to update the provider. */
  updateUrl?: string;
  /** Report whether the provider is installed and which version. Runs only when a user asks. */
  inspect?(context: ProviderInstallationContext): Promise<ProviderInspection>;
  /**
   * Report whether a newer version than `installedVersion` is available. The provider decides how
   * to find out and what counts as newer; Paseo shows the result as written. Return `unknown` when
   * it cannot tell. Runs only when a user asks, never before a session, and only after `inspect`
   * reports the provider installed. Paseo reuses the answer while `inspect` reports the same
   * version.
   */
  checkForUpdates?(context: ProviderUpdateCheckContext): Promise<ProviderUpdateCheck>;
  /**
   * Update the provider, usually by running its CLI's own updater. Paseo shows everything passed
   * to `report` while it runs, then the returned message. A throw is a failure with its message.
   * Runs only when a user asks. Paseo sets no deadline; `signal` aborts when the daemon stops.
   */
  update?(context: ProviderUpdateContext): Promise<ProviderUpdateResult>;
}

export interface ProviderUpdateCheckContext extends ProviderInstallationContext {
  /**
   * The version `inspect` reported, as written. Absent when `inspect` reported none or the
   * provider declares no `inspect`.
   */
  installedVersion?: string;
}

export interface ProviderUpdateContext extends ProviderInstallationContext {
  /** Shows output to the user as it happens, unchanged and in order. */
  report(event: ProviderUpdateReport): void;
}

export const ProviderUpdateReportSchema = z
  .object({ type: z.enum(["stdout", "stderr", "message"]), text: z.string() })
  .strip();

export type ProviderUpdateReport = z.infer<typeof ProviderUpdateReportSchema>;

export const ProviderUpdateResultSchema = z.discriminatedUnion("status", [
  /** `message` is shown as written, such as which version is now installed. */
  z.object({ status: z.literal("succeeded"), message: z.string().optional() }).strip(),
  z.object({ status: z.literal("failed"), message: z.string() }).strip(),
]);

export type ProviderUpdateResult = z.infer<typeof ProviderUpdateResultSchema>;

export interface ProviderInstallationContext {
  /** The launch a session would use. Absent when the provider declares no `command`. */
  launch?: ProviderInstallationLaunch;
  /** Aborted when Paseo stops waiting for the result. */
  signal: AbortSignal;
}

export interface ProviderInstallationLaunch extends ProviderLaunch {
  /** False when the executable was not found; `command` is then the configured command as written. */
  resolved: boolean;
}

export const ProviderInspectionSchema = z.discriminatedUnion("status", [
  /** `version` is shown as written and passed to `checkForUpdates`; Paseo does not parse it. */
  z.object({ status: z.literal("installed"), version: z.string().optional() }).strip(),
  z.object({ status: z.literal("not_installed") }).strip(),
]);

export type ProviderInspection = z.infer<typeof ProviderInspectionSchema>;

export const ProviderUpdateCheckSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("current") }).strip(),
  /** `versions` and `message` are shown as written; Paseo does not parse, sort or compare them. */
  z
    .object({
      status: z.literal("available"),
      versions: z.array(z.string()).optional(),
      message: z.string().optional(),
    })
    .strip(),
  z.object({ status: z.literal("unknown"), message: z.string().optional() }).strip(),
]);

export type ProviderUpdateCheck = z.infer<typeof ProviderUpdateCheckSchema>;

export type ProviderCatalogOptions =
  | { scope: "global"; force?: boolean; launch?: ProviderLaunch }
  | { scope: "workspace"; cwd: string; force?: boolean; launch?: ProviderLaunch };

export const ProviderLaunchSchema = z
  .object({
    /** Resolved executable path. */
    command: z.string().min(1),
    args: z.array(z.string()),
    /** Complete daemon-owned environment, including overrides and parent-session stripping. */
    env: z.record(z.string(), z.string()),
  })
  .strip();

export type ProviderLaunch = z.infer<typeof ProviderLaunchSchema>;

export interface ProviderStatusRequest {
  launch?: ProviderLaunch;
}

export const ProviderStatusSchema = z.discriminatedUnion("available", [
  z.object({ available: z.literal(true), diagnostic: z.string().optional() }).strip(),
  z.object({ available: z.literal(false), diagnostic: z.string().min(1) }).strip(),
]);

export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

export interface ProviderConnectRequest {
  launch?: ProviderLaunch;
  clientInfo?: ProviderClientInfo;
  versions: readonly number[];
  capabilities: readonly string[];
  /**
   * Host-owned binary attachment storage capability. Always injected by the Paseo host and plugin
   * worker; optional so standalone provider unit tests can omit it.
   */
  readonly attachments?: PluginAttachments;
}

export interface ProviderConnection {
  readonly version: number;
  readonly capabilities: readonly string[];
  send(input: ProviderInput): Promise<void>;
  onEvent(listener: (event: ProviderEvent) => void): () => void;
  close(): Promise<void>;
}

export interface ProviderPersistence {
  version: number;
  data: JsonValue;
}

export type ProviderMcpServerConfig =
  | {
      type: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
      alwaysLoad?: boolean;
    }
  | {
      type: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
      alwaysLoad?: boolean;
    };

export interface ProviderToolPolicy {
  preapproved: Array<{ kind: "mcp"; server: string; tool: string }>;
}

export interface ProviderSessionConfig {
  cwd: string;
  env: Readonly<Record<string, string>>;
  systemPrompt?: string;
  mcpServers: Readonly<Record<string, ProviderMcpServerConfig>>;
  toolPolicy?: ProviderToolPolicy;
  model?: string;
  mode?: string;
  thinkingOption?: string;
  /** @deprecated The same values as `providerOptions`. */
  settings: Readonly<Record<string, JsonValue>>;
  /** The agent's options, the provider defaults from `config.json` included. */
  providerOptions?: Readonly<Record<string, unknown>>;
  title?: string;
  persist: boolean;
  /** Spawn the session as `[...wrap, command, ...args]`. Sent only with `session.launch_wrap`. */
  wrap?: readonly [string, ...string[]];
}

export interface ProviderConfigChanges {
  model?: string | null;
  mode?: string | null;
  thinkingOption?: string | null;
  /**
   * The option keys to change on the running session, with or without a control. Apply every key
   * or fail the whole request, for a key you only read when a session opens. `null` returns the
   * key to the provider's own default. The committed values come back in `session.config`.
   */
  providerOptions?: Readonly<Record<string, JsonValue>>;
  /** @deprecated Sent next to `providerOptions` to a provider that reports `settings`. */
  settings?: Readonly<Record<string, JsonValue>>;
}

export interface ProviderPrompt {
  clientMessageId: string;
  delivery: "auto" | "steer";
  input:
    | { type: "message"; content: ProviderContent[] }
    | { type: "command"; name: string; arguments: string };
  outputSchema?: JsonValue;
  clearPendingPermissions?: boolean;
}

interface ProviderForgeChangeRequestAttachment {
  type: "forge_change_request";
  mimeType: "application/paseo-forge-change-request";
  forge?: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
  baseRefName?: string | null;
  headRefName?: string | null;
}

interface ProviderForgeIssueAttachment {
  type: "forge_issue";
  mimeType: "application/paseo-forge-issue";
  forge?: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
}

interface ProviderGitHubPrAttachment {
  type: "github_pr";
  mimeType: "application/github-pr";
  number: number;
  title: string;
  url: string;
  body?: string | null;
  baseRefName?: string | null;
  headRefName?: string | null;
}

interface ProviderGitHubIssueAttachment {
  type: "github_issue";
  mimeType: "application/github-issue";
  number: number;
  title: string;
  url: string;
  body?: string | null;
}

interface ProviderTextAttachment {
  type: "text";
  mimeType: "text/plain";
  contextKind?: string;
  title?: string | null;
  text: string;
  externalResource?: {
    provider: string;
    providerLabel: string;
    resourceType: string;
    id: string;
    identifier: string;
    title: string;
    url: string;
  };
}

interface ProviderReviewAttachment {
  type: "review";
  mimeType: "application/paseo-review";
  cwd: string;
  mode: "uncommitted" | "base" | "all";
  baseRef?: string | null;
  comments: Array<{
    filePath: string;
    side: "old" | "new";
    lineNumber: number;
    body: string;
    context: {
      hunkHeader: string;
      targetLine: ProviderReviewContextLine;
      lines: ProviderReviewContextLine[];
    };
  }>;
}

interface ProviderReviewContextLine {
  oldLineNumber: number | null;
  newLineNumber: number | null;
  type: "add" | "remove" | "context";
  content: string;
}

export type ProviderContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | ProviderForgeChangeRequestAttachment
  | ProviderForgeIssueAttachment
  | ProviderGitHubPrAttachment
  | ProviderGitHubIssueAttachment
  | ProviderTextAttachment
  | ProviderReviewAttachment
  | {
      type: "uploaded_file";
      id: string;
      fileName: string;
      mimeType: string;
      size: number;
      path: string;
    };

export type ProviderInput =
  | { type: "catalog"; requestId: string; cwd?: string }
  | { type: "sessions"; requestId: string; query?: string; cwd?: string; limit?: number }
  | {
      type: "session.open";
      requestId: string;
      sessionId: string;
      config: ProviderSessionConfig;
      persistence?: ProviderPersistence;
      history: "replay" | "skip";
    }
  | { type: "session.prompt"; sessionId: string; prompt: ProviderPrompt }
  | { type: "session.interrupt"; requestId: string; sessionId: string }
  | {
      type: "session.permission";
      sessionId: string;
      permissionId: string;
      response: ProviderPermissionResponse;
    }
  | {
      type: "session.configure";
      requestId: string;
      sessionId: string;
      changes: ProviderConfigChanges;
    }
  /**
   * Rewind to the supplied `token`. Completing the request (`request.completed`) guarantees the
   * plugin rewound to that exact point (removing that prompt and everything after it for
   * `"conversation"` and `"both"`).
   */
  | {
      type: "session.revert";
      requestId: string;
      sessionId: string;
      token: JsonValue;
      scope: "conversation" | "files" | "both";
    }
  | { type: "session.archive"; requestId: string; persistence: ProviderPersistence }
  | { type: "session.unarchive"; requestId: string; persistence: ProviderPersistence }
  | { type: "session.can_stop_runtime"; requestId: string; sessionId: string }
  | { type: "session.close"; requestId: string; sessionId: string }
  /**
   * Paseo stopped waiting for the request with this `requestId`, such as a catalogue refresh that
   * passed its deadline. Stop its work and release what it started; Paseo ignores later events for
   * it. Sent only when the connection offers `request.cancel`.
   */
  | { type: "request.cancel"; requestId: string };

export interface ProviderThinkingOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: Readonly<Record<string, JsonValue>>;
}

export interface ProviderModel {
  id: string;
  aliases?: string[];
  isSelectable?: boolean;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: Readonly<Record<string, JsonValue>>;
  contextWindowMaxTokens?: number;
  thinkingOptions?: ProviderThinkingOption[];
  defaultThinkingOptionId?: string;
}

export type ProviderModePermissionTier = AgentModePermissionTier;

export interface ProviderMode {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  colorTier?: string;
  /** Security tier used for MCP mode-ceiling checks; independent of display `colorTier` and `isUnattended`. */
  permissionTier?: ProviderModePermissionTier;
  isUnattended?: boolean;
}

/**
 * Draws one top-level option key in the composer. The control holds no value: Paseo reads it
 * from the agent's options.
 */
export type ProviderOptionControl =
  | {
      type: "toggle";
      key: string;
      label: string;
      description?: string;
      /** A Lucide icon name. */
      icon?: string;
      /** Shown while the key has no value. */
      defaultValue?: boolean;
    }
  | {
      type: "select";
      key: string;
      label: string;
      description?: string;
      /** A Lucide icon name. */
      icon?: string;
      /** The choice shown while the key has no value. */
      defaultValue?: string;
      choices: ReadonlyArray<{ value: string; label: string; description?: string }>;
    };

/** @deprecated Report `controls` and `providerOptions` instead. */
export type ProviderSetting =
  | {
      type: "toggle";
      id: string;
      label: string;
      description?: string;
      value: boolean;
    }
  | {
      type: "select";
      id: string;
      label: string;
      description?: string;
      value: string | null;
      options: ReadonlyArray<{ label: string; value: string }>;
    };

export interface ProviderConfigState {
  model?: string;
  mode?: string;
  thinkingOption?: string;
  models: readonly ProviderModel[];
  modes: readonly ProviderMode[];
  thinkingOptions: readonly ProviderThinkingOption[];
  /** The option keys that get a composer control. May change at runtime, for example per model. */
  controls?: readonly ProviderOptionControl[];
  /** What the session runs with now, for the keys it reports. Publish the committed values. */
  providerOptions?: Readonly<Record<string, JsonValue>>;
  /** @deprecated Report `controls` and `providerOptions`. Each setting id is an option key. */
  settings?: readonly ProviderSetting[];
}

export interface ProviderCatalog {
  models: readonly ProviderModel[];
  modes: readonly ProviderMode[];
  thinkingOptions?: readonly ProviderThinkingOption[];
  defaultModel?: string;
  defaultMode?: string;
  defaultThinkingOption?: string;
}

export interface ProviderSessionSummary {
  persistence: ProviderPersistence;
  cwd: string;
  title?: string;
  description?: string;
  updatedAt?: string;
}

export interface ProviderCommand {
  name: string;
  description: string;
  argumentHint?: string;
  kind?: "command" | "skill";
}

export interface ProviderError {
  message: string;
  code?: string;
  diagnostic?: string;
}

export interface ProviderNotice {
  id: string;
  severity: "info" | "warning" | "error";
  title: string;
  description?: string;
  dismissed?: boolean;
}

export interface ProviderPermissionAction {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
}

export interface ProviderPermissionRequest {
  id: string;
  name: string;
  /** Set when the request is for an MCP tool. */
  mcp?: McpToolIdentity;
  kind: "tool" | "plan" | "question" | "mode" | "other";
  title?: string;
  description?: string;
  input?: Readonly<Record<string, JsonValue>>;
  detail?: ProviderToolCallDetail;
  suggestions?: Array<Record<string, JsonValue>>;
  actions?: ProviderPermissionAction[];
  metadata?: Readonly<Record<string, JsonValue>>;
}

export type ProviderPermissionResponse =
  | {
      behavior: "allow";
      selectedActionId?: string;
      updatedInput?: Record<string, JsonValue>;
      updatedPermissions?: Array<Record<string, JsonValue>>;
    }
  | {
      behavior: "deny";
      selectedActionId?: string;
      message?: string;
      interrupt?: boolean;
    };

export interface ProviderUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

/**
 * One row of provider-owned detail about a session or a turn. Format `value` for
 * reading: Paseo shows it as given.
 */
export interface ProviderMetric {
  label: string;
  value: string;
  /** Colors the value. Omit it for an ordinary value. */
  tone?: "default" | "ok" | "warning" | "danger";
}

interface ProviderTimelineIdentity {
  id: string;
  revertToken?: JsonValue;
}

export type ProviderToolCallDetail =
  | { type: "shell"; command: string; cwd?: string; output?: string; exitCode?: number | null }
  | { type: "read"; filePath: string; content?: string; offset?: number; limit?: number }
  | {
      type: "edit";
      filePath: string;
      oldString?: string;
      newString?: string;
      unifiedDiff?: string;
    }
  | { type: "write"; filePath: string; content?: string }
  | {
      type: "search";
      query: string;
      toolName?: "search" | "grep" | "glob" | "web_search";
      content?: string;
      filePaths?: string[];
      webResults?: Array<{ title: string; url: string }>;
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
      log: string;
      actions?: Array<{ index: number; toolName: string; summary?: string }>;
    }
  | {
      type: "plain_text";
      label?: string;
      text?: string;
      icon?:
        | "wrench"
        | "square_terminal"
        | "eye"
        | "pencil"
        | "search"
        | "bot"
        | "sparkles"
        | "brain"
        | "mic_vocal";
    }
  | { type: "plan"; text: string }
  | { type: "unknown"; input: JsonValue; output: JsonValue };

type ProviderToolCallItem = ProviderTimelineIdentity & {
  type: "tool_call";
  callId: string;
  name: string;
  /** Set when the call is to an MCP tool. */
  mcp?: McpToolIdentity;
  detail: ProviderToolCallDetail;
  images?: ToolCallImage[];
  metadata?: Readonly<Record<string, JsonValue>>;
} & (
    | { status: "running" | "completed" | "canceled"; error: null }
    | { status: "failed"; error: JsonValue }
  );

export type ProviderTimelineItem =
  | (ProviderTimelineIdentity & {
      type: "user_message";
      text: string;
      messageId?: string;
      clientMessageId?: string;
    })
  | (ProviderTimelineIdentity & { type: "assistant_message"; text: string; messageId?: string })
  | (ProviderTimelineIdentity & { type: "reasoning"; text: string })
  | ProviderToolCallItem
  | (ProviderTimelineIdentity & {
      type: "todo";
      items: Array<{
        text: string;
        completed: boolean;
        id?: string;
        status?: "pending" | "in_progress" | "completed";
        activeForm?: string;
      }>;
    })
  | (ProviderTimelineIdentity & { type: "error"; message: string })
  | (ProviderTimelineIdentity & {
      type: "notification";
      level: "info" | "warning" | "error";
      message: string;
    })
  | (ProviderTimelineIdentity & {
      type: "compaction";
      status: "loading" | "completed";
      trigger?: "auto" | "manual";
      preTokens?: number;
    })
  | (ProviderTimelineIdentity & {
      type: "plugin";
      pluginId: string;
      kind: string;
      version: number;
      data: JsonValue;
    });

export type ProviderEvent =
  | { type: "session.can_stop_runtime"; requestId: string; sessionId: string; canStop: boolean }
  | { type: "catalog"; requestId: string; catalog: ProviderCatalog }
  | { type: "sessions"; requestId: string; sessions: ProviderSessionSummary[] }
  | { type: "request.completed"; requestId: string }
  | { type: "request.failed"; requestId: string; error: ProviderError }
  | {
      type: "session.opened";
      requestId?: string;
      sessionId: string;
      /**
       * Stable per-parent persisted subagent ID. Defaults to `sessionId` when omitted so
       * existing plugins keep working unchanged, while connections sharing one process across
       * multiple root sessions can scope `sessionId` per root without changing persisted identity.
       */
      subagentId?: string;
      /** Direct parent in the provider session ID namespace. */
      parentSessionId?: string;
      /** ID of the spawning tool call in the direct parent's timeline. */
      toolCallId?: string;
      /** Initial subsession status. Defaults to `"running"` when omitted. */
      status?: ProviderSubsessionStatus;
      /** Optional initial subtitle shown beside the subsession status (e.g. `"State unknown"`). */
      subtitle?: string | null;
      capabilities: readonly string[];
      restoration: "core" | "parent";
      persistence?: ProviderPersistence;
      title?: string;
      description?: string;
      cwd: string;
    }
  | {
      type: "session.updated";
      sessionId: string;
      title?: string | null;
      description?: string | null;
      cwd?: string | null;
      toolCallId?: string | null;
      subtitle?: string | null;
      status?: ProviderSubsessionStatus;
    }
  | { type: "session.ready"; requestId?: string; sessionId: string }
  | { type: "session.closed"; sessionId: string; error?: ProviderError }
  | { type: "session.runtime_failed"; sessionId: string; error: ProviderError }
  | { type: "session.persistence"; sessionId: string; persistence: ProviderPersistence }
  | {
      type: "session.prompt_result";
      sessionId: string;
      clientMessageId: string;
      result:
        | { type: "turn"; turnId: string }
        | { type: "steer"; turnId: string }
        | { type: "completed" }
        | { type: "failed"; error: ProviderError };
    }
  | {
      type: "session.turn";
      sessionId: string;
      turnId: string;
      state: "started" | "completed" | "failed" | "canceled";
      error?: ProviderError;
      /** Shown on the turn's footer. Read when `state` is `"completed"`. */
      metrics?: readonly ProviderMetric[];
    }
  | { type: "session.usage"; sessionId: string; turnId?: string; usage: ProviderUsage }
  | {
      type: "session.metrics";
      sessionId: string;
      /**
       * Replaces the metrics shown for the session. An empty list clears them. Publish only when
       * `session.metrics` was negotiated: a Paseo that does not offer it rejects this event.
       */
      metrics: readonly ProviderMetric[];
    }
  | { type: "session.config"; sessionId: string; config: ProviderConfigState }
  | { type: "session.commands"; sessionId: string; commands: ProviderCommand[] }
  | {
      type: "session.permission";
      sessionId: string;
      /**
       * Turn that owns this request. `null` marks non-turn/child/background scope so a parent
       * turn ending or failing leaves it pending; omitting it keeps legacy default scoping.
       */
      turnId?: string | null;
      request: ProviderPermissionRequest;
    }
  | { type: "session.permission_resolved"; sessionId: string; permissionId: string }
  | { type: "session.notice"; sessionId: string; notice: ProviderNotice }
  | { type: "timeline.item"; sessionId: string; item: ProviderTimelineItem; timestamp?: string };

export function negotiateProviderCapabilities(
  offered: readonly string[],
  supported: readonly string[],
): readonly ProviderCapability[] {
  const known = new Set<string>(PROVIDER_CAPABILITIES);
  const supportedCapabilities = new Set(supported.filter((capability) => known.has(capability)));
  return offered.filter(
    (capability, index): capability is ProviderCapability =>
      isProviderCapability(capability) &&
      supportedCapabilities.has(capability) &&
      offered.indexOf(capability) === index,
  );
}

export function isProviderCapability(capability: string): capability is ProviderCapability {
  return new Set<string>(PROVIDER_CAPABILITIES).has(capability);
}

function requiredPromptCapabilities(prompt: ProviderPrompt): readonly ProviderCapability[] {
  const capabilities: ProviderCapability[] = [];
  if (prompt.delivery === "steer") capabilities.push("prompt.steer");
  if (prompt.input.type === "command") capabilities.push("prompt.command");
  else {
    capabilities.push("prompt.message");
    if (prompt.input.content.some((part) => part.type === "image")) {
      capabilities.push("prompt.image");
    }
  }
  if (prompt.outputSchema !== undefined) capabilities.push("prompt.output_schema");
  return capabilities;
}

export function requiredProviderCapabilities(input: ProviderInput): readonly ProviderCapability[] {
  switch (input.type) {
    case "session.can_stop_runtime":
      return ["session.can_stop_runtime"];
    case "request.cancel":
      return ["request.cancel"];
    case "catalog":
    case "session.interrupt":
    case "session.close":
      return [];
    case "sessions":
      return ["session.list"];
    case "session.open": {
      const capabilities: ProviderCapability[] = [];
      if (input.persistence) capabilities.push("session.persistence");
      if (input.config.toolPolicy) capabilities.push("permission.tool_policy");
      if (input.config.wrap) capabilities.push("session.launch_wrap");
      return capabilities;
    }
    case "session.prompt":
      return requiredPromptCapabilities(input.prompt);
    case "session.permission":
      return ["permission"];
    case "session.configure":
      return ["session.configure"];
    case "session.revert":
      return [`session.revert.${input.scope}`];
    case "session.archive":
      return ["session.archive"];
    case "session.unarchive":
      return ["session.unarchive"];
  }
}

export function requireProviderCapabilities(
  capabilities: readonly string[],
  input: ProviderInput,
): void {
  for (const capability of requiredProviderCapabilities(input)) {
    if (!capabilities.includes(capability)) {
      throw new Error(`Provider does not support ${capability}`);
    }
  }
}

const idSchema = z.string().min(1);
const jsonObjectSchema = z.record(z.string(), z.json());
const providerErrorSchema = z
  .object({ message: z.string(), code: z.string().optional(), diagnostic: z.string().optional() })
  .strip();
const persistenceSchema = z
  .object({ version: z.number().int().nonnegative(), data: z.json() })
  .strip();
const mcpServerSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("stdio"),
      command: z.string(),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      alwaysLoad: z.boolean().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("http"),
      url: z.string(),
      headers: z.record(z.string(), z.string()).optional(),
      alwaysLoad: z.boolean().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("sse"),
      url: z.string(),
      headers: z.record(z.string(), z.string()).optional(),
      alwaysLoad: z.boolean().optional(),
    })
    .strip(),
]);
const toolPolicySchema = z
  .object({
    preapproved: z.array(
      z.object({ kind: z.literal("mcp"), server: idSchema, tool: idSchema }).strip(),
    ),
  })
  .strip();
const providerPermissionResponseSchema: z.ZodType<ProviderPermissionResponse> =
  z.discriminatedUnion("behavior", [
    z
      .object({
        behavior: z.literal("allow"),
        selectedActionId: z.string().optional(),
        updatedInput: jsonObjectSchema.optional(),
        updatedPermissions: z.array(jsonObjectSchema).optional(),
      })
      .strip(),
    z
      .object({
        behavior: z.literal("deny"),
        selectedActionId: z.string().optional(),
        message: z.string().optional(),
        interrupt: z.boolean().optional(),
      })
      .strip(),
  ]);
const sessionConfigSchema = z
  .object({
    cwd: z.string(),
    env: z.record(z.string(), z.string()),
    systemPrompt: z.string().optional(),
    mcpServers: z.record(z.string(), mcpServerSchema),
    toolPolicy: toolPolicySchema.optional(),
    model: z.string().optional(),
    mode: z.string().optional(),
    thinkingOption: z.string().optional(),
    settings: jsonObjectSchema,
    providerOptions: z.record(z.string(), z.unknown()).optional(),
    title: z.string().optional(),
    persist: z.boolean(),
    wrap: z.tuple([z.string().min(1)], z.string()).optional(),
  })
  .strip();
const externalResourceSchema = z
  .object({
    provider: z.string(),
    providerLabel: z.string(),
    resourceType: z.string(),
    id: z.string(),
    identifier: z.string(),
    title: z.string(),
    url: z.string(),
  })
  .strip();
const reviewContextLineSchema = z
  .object({
    oldLineNumber: z.number().int().positive().nullable(),
    newLineNumber: z.number().int().positive().nullable(),
    type: z.enum(["add", "remove", "context"]),
    content: z.string(),
  })
  .strip();
const providerContentSchema: z.ZodType<ProviderContent> = z.union([
  z.object({ type: z.literal("text"), text: z.string() }).strip(),
  z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }).strip(),
  z
    .object({
      type: z.literal("forge_change_request"),
      mimeType: z.literal("application/paseo-forge-change-request"),
      forge: z.string().optional(),
      number: z.number().int().positive(),
      title: z.string(),
      url: z.string(),
      body: z.string().nullable().optional(),
      projectPath: z.string().optional(),
      baseRefName: z.string().nullable().optional(),
      headRefName: z.string().nullable().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("forge_issue"),
      mimeType: z.literal("application/paseo-forge-issue"),
      forge: z.string().optional(),
      number: z.number().int().positive(),
      title: z.string(),
      url: z.string(),
      body: z.string().nullable().optional(),
      projectPath: z.string().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("github_pr"),
      mimeType: z.literal("application/github-pr"),
      number: z.number().int().positive(),
      title: z.string(),
      url: z.string(),
      body: z.string().nullable().optional(),
      baseRefName: z.string().nullable().optional(),
      headRefName: z.string().nullable().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("github_issue"),
      mimeType: z.literal("application/github-issue"),
      number: z.number().int().positive(),
      title: z.string(),
      url: z.string(),
      body: z.string().nullable().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("text"),
      mimeType: z.literal("text/plain"),
      contextKind: z.string().optional(),
      title: z.string().nullable().optional(),
      text: z.string(),
      externalResource: externalResourceSchema.optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("review"),
      mimeType: z.literal("application/paseo-review"),
      cwd: z.string(),
      mode: z.enum(["uncommitted", "base", "all"]),
      baseRef: z.string().nullable().optional(),
      comments: z.array(
        z
          .object({
            filePath: z.string(),
            side: z.enum(["old", "new"]),
            lineNumber: z.number().int().positive(),
            body: z.string(),
            context: z
              .object({
                hunkHeader: z.string(),
                targetLine: reviewContextLineSchema,
                lines: z.array(reviewContextLineSchema),
              })
              .strip(),
          })
          .strip(),
      ),
    })
    .strip(),
  z
    .object({
      type: z.literal("uploaded_file"),
      id: z.string(),
      fileName: z.string(),
      mimeType: z.string(),
      size: z.number().int().nonnegative(),
      path: z.string(),
    })
    .strip(),
]);
const promptSchema = z
  .object({
    clientMessageId: idSchema,
    delivery: z.enum(["auto", "steer"]),
    input: z.discriminatedUnion("type", [
      z.object({ type: z.literal("message"), content: z.array(providerContentSchema) }).strip(),
      z.object({ type: z.literal("command"), name: idSchema, arguments: z.string() }).strip(),
    ]),
    outputSchema: z.json().optional(),
    clearPendingPermissions: z.boolean().optional(),
  })
  .strip();
const configChangesSchema = z
  .object({
    model: z.string().nullable().optional(),
    mode: z.string().nullable().optional(),
    thinkingOption: z.string().nullable().optional(),
    providerOptions: jsonObjectSchema.optional(),
    settings: jsonObjectSchema.optional(),
  })
  .strip();

export const ProviderInputSchema: z.ZodType<ProviderInput> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("catalog"), requestId: idSchema, cwd: z.string().optional() }).strip(),
  z
    .object({
      type: z.literal("sessions"),
      requestId: idSchema,
      query: z.string().optional(),
      cwd: z.string().optional(),
      limit: z.number().int().positive().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.open"),
      requestId: idSchema,
      sessionId: idSchema,
      config: sessionConfigSchema,
      persistence: persistenceSchema.optional(),
      history: z.enum(["replay", "skip"]),
    })
    .strip(),
  z
    .object({ type: z.literal("session.prompt"), sessionId: idSchema, prompt: promptSchema })
    .strip(),
  z
    .object({ type: z.literal("session.interrupt"), requestId: idSchema, sessionId: idSchema })
    .strip(),
  z
    .object({
      type: z.literal("session.permission"),
      sessionId: idSchema,
      permissionId: idSchema,
      response: providerPermissionResponseSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.configure"),
      requestId: idSchema,
      sessionId: idSchema,
      changes: configChangesSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.revert"),
      requestId: idSchema,
      sessionId: idSchema,
      token: z.json(),
      scope: z.enum(["conversation", "files", "both"]),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.archive"),
      requestId: idSchema,
      persistence: persistenceSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.unarchive"),
      requestId: idSchema,
      persistence: persistenceSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.can_stop_runtime"),
      requestId: idSchema,
      sessionId: idSchema,
    })
    .strip(),
  z.object({ type: z.literal("session.close"), requestId: idSchema, sessionId: idSchema }).strip(),
  z.object({ type: z.literal("request.cancel"), requestId: idSchema }).strip(),
]);

const modePermissionTierSchema = z.enum(AGENT_MODE_PERMISSION_TIERS);
const modeSchema = z
  .object({
    id: idSchema,
    label: z.string(),
    description: z.string().optional(),
    icon: z.string().optional(),
    colorTier: z.string().optional(),
    permissionTier: modePermissionTierSchema.optional(),
    isUnattended: z.boolean().optional(),
  })
  .strip();
const selectOptionSchema = z
  .object({
    id: idSchema,
    label: z.string(),
    description: z.string().optional(),
    isDefault: z.boolean().optional(),
    metadata: jsonObjectSchema.optional(),
  })
  .strip();
const modelSchema = z
  .object({
    id: idSchema,
    aliases: z.array(z.string()).optional(),
    isSelectable: z.boolean().optional(),
    label: z.string(),
    description: z.string().optional(),
    isDefault: z.boolean().optional(),
    metadata: jsonObjectSchema.optional(),
    contextWindowMaxTokens: z.number().optional(),
    thinkingOptions: z.array(selectOptionSchema).optional(),
    defaultThinkingOptionId: z.string().optional(),
  })
  .strip();
const settingSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("toggle"),
      id: idSchema,
      label: z.string(),
      description: z.string().optional(),
      value: z.boolean(),
    })
    .strip(),
  z
    .object({
      type: z.literal("select"),
      id: idSchema,
      label: z.string(),
      description: z.string().optional(),
      value: z.string().nullable(),
      options: z.array(z.object({ label: z.string(), value: z.string() }).strip()),
    })
    .strip(),
]);
const controlSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("toggle"),
      key: idSchema,
      label: z.string(),
      description: z.string().optional(),
      icon: z.string().optional(),
      defaultValue: z.boolean().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("select"),
      key: idSchema,
      label: z.string(),
      description: z.string().optional(),
      icon: z.string().optional(),
      defaultValue: z.string().optional(),
      choices: z.array(
        z
          .object({ value: z.string(), label: z.string(), description: z.string().optional() })
          .strip(),
      ),
    })
    .strip(),
]);
const configStateSchema = z
  .object({
    model: z.string().optional(),
    mode: z.string().optional(),
    thinkingOption: z.string().optional(),
    models: z.array(modelSchema),
    modes: z.array(modeSchema),
    thinkingOptions: z.array(selectOptionSchema),
    controls: z.array(controlSchema).optional(),
    providerOptions: jsonObjectSchema.optional(),
    settings: z.array(settingSchema).optional(),
  })
  .strip();
const catalogSchema = z
  .object({
    models: z.array(modelSchema),
    modes: z.array(modeSchema),
    thinkingOptions: z.array(selectOptionSchema).optional(),
    defaultModel: z.string().optional(),
    defaultMode: z.string().optional(),
    defaultThinkingOption: z.string().optional(),
  })
  .strip();
const noticeSchema = z
  .object({
    id: idSchema,
    severity: z.enum(["info", "warning", "error"]),
    title: z.string(),
    description: z.string().optional(),
    dismissed: z.boolean().optional(),
  })
  .strip();
const commandSchema = z
  .object({
    name: idSchema,
    description: z.string(),
    argumentHint: z.string().optional(),
    kind: z.enum(["command", "skill"]).optional(),
  })
  .strip();
const usageSchema = z
  .object({
    inputTokens: z.number().optional(),
    cachedInputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    totalCostUsd: z.number().optional(),
    contextWindowMaxTokens: z.number().optional(),
    contextWindowUsedTokens: z.number().optional(),
  })
  .strip();
const metricSchema = z
  .object({
    label: z.string(),
    value: z.string(),
    tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
  })
  .strip();
const worktreeCommandSchema = z
  .object({
    index: z.number().int().positive(),
    command: z.string(),
    cwd: z.string(),
    log: z.string(),
    status: z.enum(["running", "completed", "failed"]),
    exitCode: z.number().nullable(),
    durationMs: z.number().nonnegative().optional(),
  })
  .strip();
const toolCallDetailSchema: z.ZodType<ProviderToolCallDetail> = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("shell"),
      command: z.string(),
      cwd: z.string().optional(),
      description: z.string().optional(),
      output: z.string().optional(),
      exitCode: z.number().nullable().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("read"),
      filePath: z.string(),
      content: z.string().optional(),
      offset: z.number().optional(),
      limit: z.number().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("edit"),
      filePath: z.string(),
      oldString: z.string().optional(),
      newString: z.string().optional(),
      unifiedDiff: z.string().optional(),
    })
    .strip(),
  z
    .object({ type: z.literal("write"), filePath: z.string(), content: z.string().optional() })
    .strip(),
  z
    .object({
      type: z.literal("search"),
      query: z.string(),
      toolName: z.enum(["search", "grep", "glob", "web_search"]).optional(),
      content: z.string().optional(),
      filePaths: z.array(z.string()).optional(),
      webResults: z.array(z.object({ title: z.string(), url: z.string() }).strip()).optional(),
      annotations: z.array(z.string()).optional(),
      numFiles: z.number().optional(),
      numMatches: z.number().optional(),
      durationMs: z.number().optional(),
      durationSeconds: z.number().optional(),
      truncated: z.boolean().optional(),
      mode: z.enum(["content", "files_with_matches", "count"]).optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("fetch"),
      url: z.string(),
      prompt: z.string().optional(),
      result: z.string().optional(),
      code: z.number().optional(),
      codeText: z.string().optional(),
      bytes: z.number().optional(),
      durationMs: z.number().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("worktree_setup"),
      worktreePath: z.string(),
      branchName: z.string(),
      log: z.string(),
      commands: z.array(worktreeCommandSchema),
      truncated: z.boolean().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("sub_agent"),
      subAgentType: z.string().optional(),
      description: z.string().optional(),
      childSessionId: z.string().optional(),
      log: z.string(),
      actions: z
        .array(
          z
            .object({
              index: z.number().int().positive(),
              toolName: z.string(),
              summary: z.string().optional(),
            })
            .strip(),
        )
        .optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("plain_text"),
      label: z.string().optional(),
      text: z.string().optional(),
      icon: z
        .enum([
          "wrench",
          "square_terminal",
          "eye",
          "pencil",
          "search",
          "bot",
          "sparkles",
          "brain",
          "mic_vocal",
        ])
        .optional(),
    })
    .strip(),
  z.object({ type: z.literal("plan"), text: z.string() }).strip(),
  z.object({ type: z.literal("unknown"), input: z.json(), output: z.json() }).strip(),
]);
const mcpToolIdentitySchema = z.object({ server: z.string(), tool: z.string() }).strip();
const timelineIdentityShape = { id: idSchema, revertToken: z.json().optional() };
const toolCallBaseShape = {
  ...timelineIdentityShape,
  type: z.literal("tool_call"),
  callId: idSchema,
  name: z.string(),
  mcp: mcpToolIdentitySchema.optional(),
  detail: toolCallDetailSchema,
  images: z.array(ToolCallImageSchema).optional(),
  metadata: jsonObjectSchema.optional(),
};
const timelineItemSchema: z.ZodType<ProviderTimelineItem> = z.union([
  z
    .object({
      ...timelineIdentityShape,
      type: z.literal("user_message"),
      text: z.string(),
      messageId: z.string().optional(),
      clientMessageId: z.string().optional(),
    })
    .strip(),
  z
    .object({
      ...timelineIdentityShape,
      type: z.literal("assistant_message"),
      text: z.string(),
      messageId: z.string().optional(),
    })
    .strip(),
  z.object({ ...timelineIdentityShape, type: z.literal("reasoning"), text: z.string() }).strip(),
  z.object({ ...toolCallBaseShape, status: z.literal("running"), error: z.null() }).strip(),
  z.object({ ...toolCallBaseShape, status: z.literal("completed"), error: z.null() }).strip(),
  z.object({ ...toolCallBaseShape, status: z.literal("failed"), error: z.json() }).strip(),
  z.object({ ...toolCallBaseShape, status: z.literal("canceled"), error: z.null() }).strip(),
  z
    .object({
      ...timelineIdentityShape,
      type: z.literal("todo"),
      items: z.array(
        z
          .object({
            text: z.string(),
            completed: z.boolean(),
            id: z.string().optional(),
            status: z.enum(["pending", "in_progress", "completed"]).optional(),
            activeForm: z.string().optional(),
          })
          .strip(),
      ),
    })
    .strip(),
  z.object({ ...timelineIdentityShape, type: z.literal("error"), message: z.string() }).strip(),
  z
    .object({
      ...timelineIdentityShape,
      type: z.literal("notification"),
      level: z.enum(["info", "warning", "error"]),
      message: z.string(),
    })
    .strip(),
  z
    .object({
      ...timelineIdentityShape,
      type: z.literal("compaction"),
      status: z.enum(["loading", "completed"]),
      trigger: z.enum(["auto", "manual"]).optional(),
      preTokens: z.number().optional(),
    })
    .strip(),
  z
    .object({
      ...timelineIdentityShape,
      type: z.literal("plugin"),
      pluginId: idSchema,
      kind: z.string(),
      version: z.number(),
      data: z.json(),
    })
    .strip(),
]);
const permissionActionSchema = z
  .object({
    id: idSchema,
    label: z.string(),
    behavior: z.enum(["allow", "deny"]),
    variant: z.enum(["primary", "secondary", "danger"]).optional(),
    intent: z.enum(["implement", "implement_resume", "dismiss"]).optional(),
  })
  .strip();
const providerPermissionRequestSchema: z.ZodType<ProviderPermissionRequest> = z
  .object({
    id: idSchema,
    name: z.string(),
    mcp: mcpToolIdentitySchema.optional(),
    kind: z.enum(["tool", "plan", "question", "mode", "other"]),
    title: z.string().optional(),
    description: z.string().optional(),
    input: jsonObjectSchema.optional(),
    detail: toolCallDetailSchema.optional(),
    suggestions: z.array(jsonObjectSchema).optional(),
    actions: z.array(permissionActionSchema).optional(),
    metadata: jsonObjectSchema.optional(),
  })
  .strip();

const subsessionStatusSchema = z.enum(PROVIDER_SUBSESSION_STATUSES);

export const ProviderEventSchema: z.ZodType<ProviderEvent> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("catalog"), requestId: idSchema, catalog: catalogSchema }).strip(),
  z
    .object({
      type: z.literal("sessions"),
      requestId: idSchema,
      sessions: z.array(
        z
          .object({
            persistence: persistenceSchema,
            cwd: z.string(),
            title: z.string().optional(),
            description: z.string().optional(),
            updatedAt: z.string().optional(),
          })
          .strip(),
      ),
    })
    .strip(),
  z.object({ type: z.literal("request.completed"), requestId: idSchema }).strip(),
  z
    .object({ type: z.literal("request.failed"), requestId: idSchema, error: providerErrorSchema })
    .strip(),
  z
    .object({
      type: z.literal("session.opened"),
      requestId: idSchema.optional(),
      sessionId: idSchema,
      subagentId: idSchema.optional(),
      parentSessionId: idSchema.optional(),
      toolCallId: idSchema.optional(),
      status: subsessionStatusSchema.optional(),
      subtitle: z.string().nullable().optional(),
      capabilities: z.array(z.string()),
      restoration: z.enum(["core", "parent"]),
      persistence: persistenceSchema.optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      cwd: z.string(),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.updated"),
      sessionId: idSchema,
      title: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      cwd: z.string().nullable().optional(),
      toolCallId: idSchema.nullable().optional(),
      subtitle: z.string().nullable().optional(),
      status: subsessionStatusSchema.optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.ready"),
      requestId: idSchema.optional(),
      sessionId: idSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.can_stop_runtime"),
      requestId: idSchema,
      sessionId: idSchema,
      canStop: z.boolean(),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.closed"),
      sessionId: idSchema,
      error: providerErrorSchema.optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.runtime_failed"),
      sessionId: idSchema,
      error: providerErrorSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.persistence"),
      sessionId: idSchema,
      persistence: persistenceSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.prompt_result"),
      sessionId: idSchema,
      clientMessageId: idSchema,
      result: z.discriminatedUnion("type", [
        z.object({ type: z.literal("turn"), turnId: idSchema }).strip(),
        z.object({ type: z.literal("steer"), turnId: idSchema }).strip(),
        z.object({ type: z.literal("completed") }).strip(),
        z.object({ type: z.literal("failed"), error: providerErrorSchema }).strip(),
      ]),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.turn"),
      sessionId: idSchema,
      turnId: idSchema,
      state: z.enum(["started", "completed", "failed", "canceled"]),
      error: providerErrorSchema.optional(),
      metrics: z.array(metricSchema).optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.usage"),
      sessionId: idSchema,
      turnId: idSchema.optional(),
      usage: usageSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.metrics"),
      sessionId: idSchema,
      metrics: z.array(metricSchema),
    })
    .strip(),
  z
    .object({ type: z.literal("session.config"), sessionId: idSchema, config: configStateSchema })
    .strip(),
  z
    .object({
      type: z.literal("session.commands"),
      sessionId: idSchema,
      commands: z.array(commandSchema),
    })
    .strip(),
  z
    .object({
      type: z.literal("session.permission"),
      sessionId: idSchema,
      turnId: idSchema.nullable().optional(),
      request: providerPermissionRequestSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("session.permission_resolved"),
      sessionId: idSchema,
      permissionId: idSchema,
    })
    .strip(),
  z
    .object({ type: z.literal("session.notice"), sessionId: idSchema, notice: noticeSchema })
    .strip(),
  z
    .object({
      type: z.literal("timeline.item"),
      sessionId: idSchema,
      item: timelineItemSchema,
      timestamp: z.string().optional(),
    })
    .strip(),
]);

// The daemon and a plugin are built against different versions of this package, so both readers
// ignore keys they do not know and skip list elements of a kind they do not know. New behavior a
// reader must not ignore is negotiated through provider capabilities.

/** Reads input from Paseo. Throws when it is not valid input this plugin understands. */
export function parseProviderInput(input: unknown): ProviderInput {
  const result = safeParseSkippingUnknownVariants(ProviderInputSchema, input);
  if (!result.success) throw result.error;
  return result.data;
}

/**
 * Reads an event from a provider. Returns `null` for an event of a kind this Paseo does not know,
 * which the caller drops; throws when the event is malformed.
 */
export function parseProviderEvent(event: unknown): ProviderEvent | null {
  const result = safeParseSkippingUnknownVariants(ProviderEventSchema, event);
  if (result.success) return result.data;
  if (result.unknownVariant) return null;
  throw result.error;
}

export {
  DirectoryFieldValueSchema,
  type DirectoryFieldValue,
} from "@getpaseo/protocol/provider-config";
