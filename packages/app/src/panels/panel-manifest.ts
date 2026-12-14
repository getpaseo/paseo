import type { PluginPanelTargetParams } from "@getpaseo/plugin/client";
import { z } from "zod";
import { isAbsolutePath } from "@/utils/path";
import { normalizeWorkspaceTabTarget } from "@/workspace-tabs/identity";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

/** Where a tab renders: a split pane, the Explorer dock, or the compact workspace sheet. */
export type PaneHost = "main" | "explorer" | "sheet";

/** How a target behaves while it is shown in the compact workspace sheet. */
export interface CompactSheetPolicy {
  /** The sheet offers Open as tab, which moves the same tab into the focused pane. */
  openAsTab: boolean;
}

/** Facts about a target that live outside the layout, resolved lazily by the workspace. */
export interface PanelTargetFacts {
  isWorkspaceRootAgent(agentId: string): boolean;
}

type CompactSheetRule<K extends WorkspaceTabTarget["kind"]> =
  | CompactSheetPolicy
  | null
  | ((
      target: Extract<WorkspaceTabTarget, { kind: K }>,
      facts: PanelTargetFacts,
    ) => CompactSheetPolicy | null);

/** What opening a panel by its public identity asks the workspace to do. */
export interface PanelOpenRequest {
  target: WorkspaceTabTarget;
  /** A workspace-relative path the panel expands to and selects once it shows. */
  revealPath?: string;
}

/**
 * How plugins name a kind and spell one instance of it. Ids and param names are a published
 * contract: add optional params, never rename, narrow or require one.
 */
export interface PanelPublicIdentity<
  K extends WorkspaceTabTarget["kind"] = WorkspaceTabTarget["kind"],
> {
  publicId: `paseo/${string}`;
  toParams(target: Extract<WorkspaceTabTarget, { kind: K }>): PluginPanelTargetParams;
  /** Null for params this panel does not accept. */
  fromParams(params: PluginPanelTargetParams): PanelOpenRequest | null;
}

export interface PanelManifest<K extends WorkspaceTabTarget["kind"] = WorkspaceTabTarget["kind"]> {
  kind: K;
  /** The sheet is never listed: a kind renders there exactly when it has a `compactSheet` rule. */
  supportedHosts: readonly Exclude<PaneHost, "sheet">[];
  showCloseButton: boolean;
  singleton: boolean;
  /**
   * On compact layouts, revealing this target opens it in the workspace sheet over the current
   * tab instead of adding a tab. `null` keeps it in the tab strip.
   */
  compactSheet: CompactSheetRule<K>;
  resourceKey(target: Extract<WorkspaceTabTarget, { kind: K }>): string;
  /** One instance, such as an agent's chat or a terminal, never has a second tab. */
  oneTabPerInstance: boolean;
  /** Null for a kind plugins cannot open. */
  public: PanelPublicIdentity<K> | null;
}

type PanelManifestByKind = {
  [K in WorkspaceTabTarget["kind"]]: PanelManifest<K>;
};

function publicPanel<K extends WorkspaceTabTarget["kind"], Params>(input: {
  publicId: `paseo/${string}`;
  params: z.ZodType<Params>;
  toRequest(params: Params): PanelOpenRequest;
  toParams(target: Extract<WorkspaceTabTarget, { kind: K }>): PluginPanelTargetParams;
}): PanelPublicIdentity<K> {
  return {
    publicId: input.publicId,
    toParams: input.toParams,
    fromParams(params) {
      const parsed = input.params.safeParse(params);
      if (!parsed.success) return null;
      const request = input.toRequest(parsed.data);
      const target = normalizeWorkspaceTabTarget(request.target);
      return target ? { ...request, target } : null;
    },
  };
}

const noParams = z.strictObject({});

const lineNumber = z.number().int().positive();

const fileParams = z
  .strictObject({
    path: z.string(),
    lineStart: lineNumber.optional(),
    lineEnd: lineNumber.optional(),
  })
  .refine(
    ({ lineStart, lineEnd }) =>
      lineEnd === undefined || (lineStart !== undefined && lineEnd >= lineStart),
  );

const filesParams = z.strictObject({
  reveal: z
    .string()
    .transform((path) => path.trim().replace(/\\/g, "/"))
    .refine((path) => path.length > 0 && !isAbsolutePath(path) && !path.split("/").includes(".."))
    .optional(),
});

const manifests = {
  new_tab: {
    kind: "new_tab",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: null,
    resourceKey: () => "new_tab",
    public: null,
  },
  draft: {
    kind: "draft",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: null,
    resourceKey: (target) => target.draftId,
    public: null,
  },
  agent: {
    kind: "agent",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: true,
    compactSheet: (target, facts) =>
      facts.isWorkspaceRootAgent(target.agentId) ? null : { openAsTab: true },
    resourceKey: (target) => target.agentId,
    public: publicPanel<"agent", { agentId: string }>({
      publicId: "paseo/agent",
      params: z.strictObject({ agentId: z.string() }),
      toRequest: ({ agentId }) => ({ target: { kind: "agent", agentId } }),
      toParams: ({ agentId }) => ({ agentId }),
    }),
  },
  provider_subagent: {
    kind: "provider_subagent",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: { openAsTab: false },
    resourceKey: (target) => `${target.parentAgentId}:${target.subagentId}`,
    public: publicPanel<"provider_subagent", { parentAgentId: string; subagentId: string }>({
      publicId: "paseo/subagent",
      params: z.strictObject({ parentAgentId: z.string(), subagentId: z.string() }),
      toRequest: (params) => ({ target: { kind: "provider_subagent", ...params } }),
      toParams: ({ parentAgentId, subagentId }) => ({ parentAgentId, subagentId }),
    }),
  },
  terminal: {
    kind: "terminal",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: true,
    compactSheet: null,
    resourceKey: (target) => target.terminalId,
    public: publicPanel<"terminal", { terminalId: string }>({
      publicId: "paseo/terminal",
      params: z.strictObject({ terminalId: z.string() }),
      toRequest: ({ terminalId }) => ({ target: { kind: "terminal", terminalId } }),
      toParams: ({ terminalId }) => ({ terminalId }),
    }),
  },
  browser: {
    kind: "browser",
    supportedHosts: ["main"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: true,
    compactSheet: null,
    resourceKey: (target) => target.browserId,
    public: publicPanel<"browser", { browserId: string }>({
      publicId: "paseo/browser",
      params: z.strictObject({ browserId: z.string() }),
      toRequest: ({ browserId }) => ({ target: { kind: "browser", browserId } }),
      toParams: ({ browserId }) => ({ browserId }),
    }),
  },
  changes_tree: {
    kind: "changes_tree",
    supportedHosts: ["explorer"],
    showCloseButton: false,
    singleton: true,
    oneTabPerInstance: true,
    compactSheet: null,
    resourceKey: () => "changes_tree",
    public: publicPanel<"changes_tree", Record<string, never>>({
      publicId: "paseo/changes",
      params: noParams,
      toRequest: () => ({ target: { kind: "changes_tree" } }),
      toParams: () => ({}),
    }),
  },
  files: {
    kind: "files",
    supportedHosts: ["explorer"],
    showCloseButton: false,
    singleton: true,
    oneTabPerInstance: true,
    compactSheet: null,
    resourceKey: () => "files",
    public: publicPanel<"files", { reveal?: string }>({
      publicId: "paseo/files",
      params: filesParams,
      toRequest: ({ reveal }) => ({ target: { kind: "files" }, revealPath: reveal }),
      // A reveal is something to do once, not part of which tab this is.
      toParams: () => ({}),
    }),
  },
  pull_request: {
    kind: "pull_request",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: null,
    resourceKey: () => "pull_request",
    public: publicPanel<"pull_request", Record<string, never>>({
      publicId: "paseo/pull-request",
      params: noParams,
      toRequest: () => ({ target: { kind: "pull_request" } }),
      toParams: () => ({}),
    }),
  },
  file: {
    kind: "file",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: { openAsTab: false },
    resourceKey: (target) => target.path,
    public: publicPanel<"file", z.infer<typeof fileParams>>({
      publicId: "paseo/file",
      params: fileParams,
      toRequest: (params) => ({ target: { kind: "file", ...params } }),
      toParams: ({ path, lineStart, lineEnd }) => ({
        path,
        ...(lineStart ? { lineStart } : {}),
        ...(lineEnd ? { lineEnd } : {}),
      }),
    }),
  },
  working_diff: {
    kind: "working_diff",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: null,
    resourceKey: () => "working_diff",
    public: publicPanel<"working_diff", Record<string, never>>({
      publicId: "paseo/diff",
      params: noParams,
      toRequest: () => ({ target: { kind: "working_diff" } }),
      toParams: () => ({}),
    }),
  },
  plugin: {
    kind: "plugin",
    // Plugin targets are narrowed by the target-aware plugin panel capability resolver.
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: null,
    resourceKey: (target) => {
      if (target.identityKey !== undefined) {
        return `${target.pluginId}:${target.panelId}:keyed:${target.context}:${target.identityKey}`;
      }
      return target.context === "agent"
        ? `${target.pluginId}:${target.panelId}:agent:${target.agentId}`
        : `${target.pluginId}:${target.panelId}:workspace`;
    },
    // Plugin panels are named by their registration, not by this kind.
    public: null,
  },
  setup: {
    kind: "setup",
    supportedHosts: ["main"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: null,
    resourceKey: (target) => target.workspaceId,
    public: null,
  },
  commit_diff: {
    kind: "commit_diff",
    supportedHosts: ["main", "explorer"],
    showCloseButton: true,
    singleton: false,
    oneTabPerInstance: false,
    compactSheet: null,
    resourceKey: (target) => target.sha,
    public: publicPanel<"commit_diff", { sha: string }>({
      publicId: "paseo/commit-diff",
      params: z.strictObject({ sha: z.string() }),
      toRequest: ({ sha }) => ({ target: { kind: "commit_diff", sha } }),
      toParams: ({ sha }) => ({ sha }),
    }),
  },
} satisfies PanelManifestByKind;

export function getPanelManifest<K extends WorkspaceTabTarget["kind"]>(kind: K): PanelManifest<K> {
  return manifests[kind] as unknown as PanelManifest<K>;
}

export function panelSupportsHost(kind: WorkspaceTabTarget["kind"], host: PaneHost): boolean {
  const manifest = getPanelManifest(kind);
  if (host === "sheet") return manifest.compactSheet !== null;
  return manifest.supportedHosts.includes(host);
}

export function panelCompactSheetPolicy(
  target: WorkspaceTabTarget,
  facts: PanelTargetFacts,
): CompactSheetPolicy | null {
  const rule = getPanelManifest(target.kind).compactSheet as CompactSheetRule<typeof target.kind>;
  return typeof rule === "function" ? rule(target as never, facts) : rule;
}

export function panelCanLaunchInPane(
  kind: WorkspaceTabTarget["kind"],
  panePanelKinds: readonly WorkspaceTabTarget["kind"][],
): boolean {
  return !getPanelManifest(kind).singleton || !panePanelKinds.includes(kind);
}

export function panelResourceKey(target: WorkspaceTabTarget): string {
  const manifest = getPanelManifest(target.kind);
  return `${target.kind}:${manifest.resourceKey(target as never)}`;
}

/** How plugins read a built-in tab back. A kind they cannot open reads as its kind name. */
export function panelPublicReference(target: Exclude<WorkspaceTabTarget, { kind: "plugin" }>): {
  panelId: string;
  params: PluginPanelTargetParams;
} {
  const identity = getPanelManifest(target.kind).public;
  if (!identity) return { panelId: `paseo/${target.kind}`, params: {} };
  return { panelId: identity.publicId, params: identity.toParams(target as never) };
}

export function findPublicPanel(publicId: string): PanelPublicIdentity | null {
  for (const manifest of Object.values(manifests)) {
    if (manifest.public?.publicId === publicId) {
      return manifest.public as unknown as PanelPublicIdentity;
    }
  }
  return null;
}
