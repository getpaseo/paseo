import type { WorkspaceRef, AgentRef, ProjectRef, TerminalRef } from "./refs.js";
import type { PluginText } from "./text.js";
import type {
  AgentMetric,
  AgentPermissionRequest,
  AgentUsage,
  JsonValue,
} from "@getpaseo/protocol/agent-types";
import type { PluginSerializableIcon } from "./icons.js";
import type { PluginRpcContract } from "./rpc.js";

export interface PluginFontSizes {
  readonly sm: number;
  readonly base: number;
  readonly lg: number;
  readonly xl: number;
  readonly "2xl": number;
  readonly "3xl": number;
  readonly "4xl": number;
  readonly content: number;
  readonly code: number;
}

export interface PluginTheme {
  /** Whether the active theme is light or dark. Older apps pass none. */
  readonly appearance?: "light" | "dark";
  readonly colors: {
    readonly surface0: string;
    readonly surface1: string;
    readonly surface2: string;
    readonly border: string;
    readonly foreground: string;
    readonly foregroundMuted: string;
    readonly accent: string;
    readonly accentForeground: string;
    readonly statusSuccess: string;
    readonly statusWarning: string;
    readonly statusDanger: string;
  };
  /** Scaled by Settings > Appearance > Interface / Content / Code size. */
  readonly fontSize?: PluginFontSizes;
}

export type WorkspaceIndicator =
  | "needs_input"
  | "failed"
  | "running"
  | "waiting"
  | "attention"
  | "done";

/** What a project's root is. Every project has one; a workspace with no project has none. */
type ProjectKind = "git" | "non_git" | "directory";

export interface PluginWorkspaceSnapshot {
  readonly ref: WorkspaceRef;
  readonly hostId: string;
  /** Null when the workspace belongs to no project. The `project*` fields are null with it. */
  readonly project: ProjectRef | null;
  readonly pinnedAt: string | null;
  readonly labels: readonly string[];
  readonly background: boolean;
  readonly branch: string | null;
  /** Null when an older host has not supplied the workspace creation time. */
  readonly createdAt: string | null;
  readonly lastPromptAt: string | null;
  readonly parentAgent: AgentRef | null;
  /**
   * The workspace whose agent created this one, on the same host. Null when the host records no
   * parent, as for root workspaces. The parent may be archived, so `useWorkspace` can return null.
   */
  readonly parentWorkspace: WorkspaceRef | null;
  readonly indicator: WorkspaceIndicator;
  readonly indicatorLabel: string | null;
  readonly id: string;
  readonly projectId: string | null;
  readonly projectDisplayName: string | null;
  readonly projectRootPath: string | null;
  readonly directory: string;
  readonly projectKind: ProjectKind | null;
  readonly kind: "directory" | "local_checkout" | "checkout" | "worktree";
  readonly name: string;
  readonly title: string | null;
  /**
   * Raw daemon status; prefer indicator for presentation. `waiting` means no turn is running and
   * an agent is waiting on background work it started or on other agents. Hosts that predate it
   * report that state as `running`.
   */
  readonly status: WorkspaceIndicator;
  readonly statusEnteredAt: string | null;
  readonly archivingAt: string | null;
  readonly diffStat: { readonly additions: number; readonly deletions: number } | null;
  /** Structured data stored on the workspace. */
  readonly metadata: Readonly<Record<string, JsonValue>>;
}

/** Snapshot values are frozen all the way down, so nested lists and objects are readonly too. */
type DeepReadonly<Value> = Value extends readonly (infer Item)[]
  ? readonly DeepReadonly<Item>[]
  : Value extends object
    ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
    : Value;

export interface PluginAgentSnapshot {
  readonly ref: AgentRef;
  readonly hostId: string;
  readonly workspace: WorkspaceRef;
  readonly parentAgent: AgentRef | null;
  readonly id: string;
  readonly workspaceId: string;
  readonly provider: string;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  /** Shells and monitors the agent left running after its turn. 0 when none are live. */
  readonly backgroundWork: { readonly count: number };
  /** A helper hidden from tabs, lists and attention. Fixed at creation. */
  readonly background: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastActivityAt: string;
  readonly title: string | null;
  readonly cwd: string;
  readonly model: string | null;
  readonly currentModeId: string | null;
  readonly thinkingOptionId: string | null;
  readonly requiresAttention: boolean;
  readonly attentionReason: "finished" | "error" | "permission" | null;
  readonly parentAgentId: string | null;
  readonly labels: Readonly<Record<string, string>>;
  /** Structured data plugins store on the agent. */
  readonly metadata: Readonly<Record<string, JsonValue>>;
  /** Token, cost and context window figures. Null until the provider reports them. */
  readonly lastUsage: Readonly<AgentUsage> | null;
  /** Provider-formatted label and value rows about the session. */
  readonly sessionMetrics: readonly Readonly<AgentMetric>[];
  /** Requests waiting for an answer. */
  readonly pendingPermissions: DeepReadonly<AgentPermissionRequest[]>;
}

export interface PluginThemeColors {
  background: string;
  foreground: string;
  raised: string;
  control: string;
  border: string;
  accent?: string;
  mutedForeground: string;
  ring: string;
  sidebar?: string;
  sidebarHover?: string;
  sidebarSelected?: string;
  surface3?: string;
  surface4?: string;
  foregroundExtraMuted?: string;
}

export interface PluginThemeContribution<Text extends PluginText = string> {
  id: string;
  name: Text;
  appearance: "light" | "dark";
  colors: PluginThemeColors;
}

export interface PluginAttachmentSourceContribution<Text extends PluginText = string> {
  id: string;
  title: Text;
  icon: PluginSerializableIcon;
  pickerTitle: Text;
  searchPlaceholder: Text;
  search: PluginRpcContract;
}

export type PluginTimelineData = JsonValue;

export interface PluginTimelineItem {
  type: "plugin";
  id?: string;
  kind: string;
  version: number;
  data: PluginTimelineData;
  /**
   * Keeps the item in the chat when Collapse turns folds its finished turn. Set it while the item
   * still needs the reader, such as an unanswered question. Applies to transformer output only.
   */
  keepVisible?: boolean;
}

export interface PluginTimelineTransformResult {
  items: PluginTimelineItem[];
}

export type PluginCleanup = () => void | Promise<void>;

export interface PluginProjectSnapshot {
  readonly ref: ProjectRef;
  readonly hostId: string;
  readonly displayName: string;
  readonly rootPath: string;
  readonly kind: ProjectKind;
  readonly iconRevision: string | null;
}

export interface PluginTerminalSnapshot {
  readonly ref: TerminalRef;
  readonly hostId: string;
  readonly workspace: WorkspaceRef;
  readonly title: string;
  readonly isScript: boolean;
  /** Null for terminals owned by workers started before timestamps were tracked. */
  readonly createdAt: string | null;
}
