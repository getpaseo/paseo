import type { PluginActionContribution, PluginKeybindingContribution } from "./actions.js";
import type { WorkspaceRef, AgentRef, ProjectRef, TerminalRef } from "../refs.js";
import type { PluginText } from "../text.js";
import type { ComponentType, ReactElement } from "react";
import type { PluginPaseoApi } from "./reference-api.js";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";
import type { PluginFile } from "./file.js";
import type { PluginPanelTargetParams, PluginWorkspaceLayout } from "./workspace-layout.js";
import type {
  PluginComposer,
  PluginComposerItemContribution,
  PluginComposerSelector,
} from "./composer.js";
import type { PluginNewWorkspaceItemContribution } from "./new-workspace.js";
import type {
  PluginRpcContract,
  PluginSubscribeOptions,
  PluginSubscriptionContract,
  PluginSubscriptionHandle,
  PluginWireInput,
} from "../rpc.js";
import type {
  PluginButtonRegistration,
  PluginHeaderButtonContribution,
  PluginComposerPillContribution,
} from "./buttons.js";
import type {
  PluginTheme,
  PluginWorkspaceSnapshot,
  PluginAgentSnapshot,
  PluginThemeContribution,
  PluginAttachmentSourceContribution,
  PluginTimelineTransformResult,
  PluginCleanup,
} from "../contracts.js";
import type { PluginIconProps, PluginSerializableIcon } from "../icons.js";
import type { PluginNotificationOpenHandler } from "./notifications.js";
import type { PluginForgeClientProviderContribution } from "../forge.js";

export interface PluginHostProps {
  theme: PluginTheme;
  host: {
    id: string;
    label: string;
  };
  layout: {
    compact: boolean;
    platform: "ios" | "android" | "web";
    insets?: PluginSafeAreaInsets;
  };
}

export interface PluginHostNavigationActions {
  readonly openAgent: (input: {
    readonly agentId: string;
    readonly serverId?: string;
    /** Select only the destination host in the sidebar and clear project/label filters. */
    readonly focusHost?: boolean;
    readonly pendingMessage?: PluginPendingAgentMessage;
  }) => void;
  readonly openWorkspace: (input: {
    readonly workspaceId: string;
    readonly serverId?: string;
    /** Select only the destination host in the sidebar and clear project/label filters. */
    readonly focusHost?: boolean;
  }) => void;
}

export interface PluginSafeAreaInsets {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface PluginNavigableHostProps extends PluginHostProps {
  /** Client-owned navigation. Undefined on older hosts; hide dependent affordances when absent. */
  readonly navigation?: PluginHostNavigationActions & {
    /** This client supports the focusHost option on agent/workspace navigation. */
    readonly supportsFocusHost?: boolean;
    /** Present only on Electron. The browser runs locally; serverId selects workspace ownership. */
    readonly openBrowser?: (input: {
      readonly url: string;
      readonly workspaceId: string;
      readonly serverId?: string;
    }) => void;
    readonly withdrawPendingAgentMessage?: (input: {
      readonly agentId: string;
      readonly clientMessageId: string;
      readonly serverId?: string;
    }) => void;
    readonly openAgentLaunch?: (
      request: PluginAgentLaunchRequest,
    ) => Promise<PluginAgentLaunchOpenResult>;
    readonly openSurface?: (id: string) => void;
    readonly openOverlay?: (Component: ComponentType<PluginOverlayProps>) => PluginOverlayHandle;
  };
}

/** String keys and values: params travel in the screen's URL. */
export type PluginScreenParams = Record<string, string>;

export interface PluginOpenScreenInput {
  screenId: string;
  params?: PluginScreenParams;
}

export interface PluginScreenLocation {
  screenId: string;
  params: PluginScreenParams;
}

export interface PluginPendingAgentMessage {
  readonly clientMessageId: string;
  readonly text: string;
  readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
  readonly attachments?: readonly {
    readonly type: "uploaded_file";
    readonly id: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly size: number;
    readonly path: string;
  }[];
}

export interface PluginOverlayProps extends PluginNavigableHostProps {
  close(): void;
}
export interface PluginOverlayHandle {
  close(): void;
}
export interface PluginAgentLaunchRequest {
  launchId: string;
  documentIncarnationId: string;
  requestFingerprint: string;
  projectId: string;
  defaultWorkspaceId?: string;
  title?: string;
  seedPrompt: string;
  clientMessageId: string;
  labels: Readonly<Record<string, string>>;
  expectedClientInstanceId?: string;
  workspace: { allowExisting: boolean; allowCreate: boolean };
  onEvent?: (event: PluginAgentLaunchEvent) => void;
}

export type PluginAgentLaunchOpenResult =
  | {
      status: "opened" | "restored";
      clientInstanceId: string;
      journalVersion: number;
      submissionState: "editable" | "outcome_unknown_readonly";
    }
  | {
      status: "completed";
      clientInstanceId: string;
      journalVersion: number;
      terminalOutcome: "agent_known" | "discarded";
      workspaceId?: string;
      agentId?: string;
    }
  | {
      status: "rejected";
      code:
        | "wrong_device"
        | "launch_key_conflict"
        | "journal_invalid"
        | "journal_persist_failed"
        | "no_eligible_workspace";
      message: string;
    };

export type PluginAgentLaunchEvent =
  | { type: "journal_ready"; clientInstanceId: string; journalVersion: number }
  | { type: "workspace_request_started"; journalVersion: number }
  | { type: "workspace_created"; workspaceId: string; journalVersion: number }
  | { type: "agent_request_started"; workspaceId: string; journalVersion: number }
  | { type: "agent_created"; workspaceId: string; agentId: string; journalVersion: number }
  | { type: "discarded"; certainty: "not_submitted"; journalVersion: number }
  | {
      type: "failed";
      stage: "journal" | "open" | "workspace_create" | "agent_create";
      certainty: "not_submitted" | "outcome_unknown";
      message: string;
      workspaceId?: string;
      journalVersion?: number;
    };

export interface PluginSurfaceProps extends PluginNavigableHostProps {}

export interface PluginScreenProps extends PluginSurfaceProps {
  /** The params the screen was opened with; `{}` when none. */
  params: PluginScreenParams;
  openScreen(input: PluginOpenScreenInput): void;
}

export interface PluginPopoverProps extends PluginSurfaceProps {
  close(): void;
  openScreen(input: PluginOpenScreenInput): void;
}

/**
 * What a composer pill item's popover receives: the base popover props plus the workspace and
 * agent of the pill that opened it. A component typed `PluginPopoverProps` still fits.
 */
export interface PluginComposerPillPopoverProps extends PluginPopoverProps {
  workspaceId: string;
  agentId: string;
}

export interface PluginComposerPillItemProps extends PluginSurfaceProps {
  workspaceId: string;
  agentId: string;
  openScreen(input: PluginOpenScreenInput): void;
  /** Anchored to the pill on wide layouts; a bottom sheet on compact layouts. */
  openPopover(Content: ComponentType<PluginComposerPillPopoverProps>): void;
}

/**
 * A pill above an agent's composer, mounted for visible agent tabs on the plugin's host.
 * Render `ComposerPill` from `@getpaseo/plugin/client/ui`, or `null` when there is nothing to show.
 */
export interface PluginComposerPillItemContribution<Text extends PluginText = string> {
  id: string;
  /** Default accessible label and compact sheet title for ComposerPill. */
  title: Text;
  Component: ComponentType<PluginComposerPillItemProps>;
}

export interface PluginSidebarItemProps extends PluginSurfaceProps {
  /** This plugin's screen open on this item's host, with its params, else null. */
  currentScreen: PluginScreenLocation | null;
  openScreen(input: PluginOpenScreenInput): void;
  /** Anchored to the item on wide layouts; a bottom sheet on compact layouts. */
  openPopover(Content: ComponentType<PluginPopoverProps>): void;
}

export interface PluginSidebarItemContribution<Text extends PluginText = string> {
  id: string;
  /** Settings row label, accessibility label, and default label for SidebarRow. */
  title: Text;
  Component: ComponentType<PluginSidebarItemProps>;
}

export interface PluginSidebarViewProps extends Pick<PluginHostProps, "theme" | "layout"> {
  active: { workspace: WorkspaceRef | null; agent: AgentRef | null };
  navigation: {
    openWorkspace(ref: WorkspaceRef): void;
    openAgent(ref: AgentRef): void;
    openTerminal(ref: TerminalRef): void;
    openProject(ref: ProjectRef): void;
  };
  dismiss(): void;
}

export interface PluginSidebarViewContribution<Text extends PluginText = string> {
  id: string;
  title: Text;
  description?: Text;
  Component: ComponentType<PluginSidebarViewProps>;
}

/** Scoped to this plugin's own registered sidebar view IDs plus `"default"`. */
export interface PluginSidebarViewController {
  isActive(viewId: string): boolean;
  select(viewId: string): Promise<void>;
  selectDefault(): Promise<void>;
  toggle(viewId: string): Promise<void>;
  subscribe(listener: () => void): PluginCleanup;
}

export interface PluginWorkspaceRowBadgeItemProps extends PluginHostProps {
  workspaceId: string;
}

/**
 * Part of the line under a workspace's title in the sidebar, on every workspace of the plugin's host.
 * Render `WorkspaceRowBadge`, or nothing when there is nothing to say about this workspace.
 */
export interface PluginWorkspaceRowBadgeItemContribution<Text extends PluginText = string> {
  id: string;
  /** The item's toggle in the sidebar's Show menu. */
  title: Text;
  icon: PluginIcon;
  Component: ComponentType<PluginWorkspaceRowBadgeItemProps>;
}

/**
 * A Lucide icon name, inline SVG markup, or a component. Components receive the surface's size
 * and color; buttons widen the props with their host and target context.
 */
export type PluginIcon<Props extends PluginIconProps = PluginIconProps> =
  | PluginSerializableIcon
  | ComponentType<Props>;

export interface PluginProviderIconProps {
  provider: string;
  /** Target host ID. Defaults to the current plugin installation's host. */
  hostId?: string;
  size?: number;
  color?: string;
}

export type PluginPanelLocation = "workspace" | "explorer";

export interface PluginOpenPanelOptions {
  location?: PluginPanelLocation;
}

interface PluginWorkspacePanelBase<Text extends PluginText = string> {
  id: string;
  title: Text;
  icon: PluginIcon;
  locations?: readonly PluginPanelLocation[];
  /**
   * Minimum width in px when shown in desktop Explorer. Ignored on compact/mobile overlays
   * and capped so the main workspace keeps >= 360px.
   */
  minWidth?: number;
}

/**
 * Per-tab handle passed to every panel component.
 *
 * `tab.state` is strictly panel-owned, opaque persisted JSON (unlike `params`, which are sent by
 * whoever opens or retargets the tab). `tab.state` is never passed to `workspaceLayout.open(...)`
 * and is preserved across in-place `params` updates, `revision` bumps, and app reloads.
 *
 * `tab` is a new object when the value of `state` changes, so a component that reads `tab.state`
 * renders again after a write that changes it. Writing a value equal to the current primitive state
 * does not. `setModified`, `setTitle`, and `setState` never change identity: destructure
 * them (`const { setTitle } = tab`) and list them as effect dependencies without re-running the
 * effect on a state write.
 */
export interface PluginTab {
  /** This tab in its workspace's layout, as `useWorkspaceLayout` reads and arranges it. */
  readonly id: string;
  /** Shows the tab's unsaved dot and asks before closing. */
  setModified(modified: boolean): void;
  /** Overrides this tab's title while mounted. Pass null or empty string to reset to the static panel title. */
  setTitle(title: string | null): void;
  /**
   * Panel-owned persisted JSON state for this tab instance.
   * Undefined until the panel calls `setState`; validate it with `useTabState`.
   */
  readonly state: unknown;
  /** Replaces this tab's persisted UI state. Callers of `workspaceLayout.open` cannot set it. */
  setState(state: JsonValue): void;
}

/**
 * Props delivered to every workspace, agent, and file panel component.
 *
 * - **`params`**: caller-sent, read-only inputs and retargeting hints validated by the panel's
 *   schema (with host-enforced `agentId` on agent panels).
 * - **`revision`**: increments every time `workspaceLayout.open` delivers or re-sends `params` to
 *   this tab (via `"reveal"` or `"background"`), even when `params` values did not change.
 * - **`tab`**: handle for panel-owned persisted UI state (`tab.state` / `tab.setState`), dirty
 *   status (`tab.setModified`), and layout tab ID (`tab.id`).
 */
export interface PluginPanelProps<Params> extends PluginSurfaceProps {
  workspaceId: string;
  /** Caller-sent, read-only inputs and retargeting hints for what this tab should show. */
  readonly params: Readonly<Params>;
  /** Increments on each `workspaceLayout.open` targeting this tab so repeated hints are observable. */
  revision: number;
  /** Per-tab handle for panel-owned persisted UI state and unsaved-work status. */
  tab: PluginTab;
  openScreen(input: PluginOpenScreenInput): void;
}
/** Zod schema accepted by `addWorkspacePanel` and `addAgentPanel` for flat primitive `params`. */
export type PluginPanelParamsSchema = ZodType<PluginPanelTargetParams>;
export interface PluginWorkspacePanelParams {}
export interface PluginAgentPanelParams {
  readonly agentId: string;
}
export interface PluginFilePanelParams {
  readonly path: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}
export interface PluginWorkspacePanelProps<
  Params = PluginWorkspacePanelParams,
> extends PluginPanelProps<Params> {
  // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
  /** @deprecated Use the panel registration to select the context. */
  context: "workspace";
}
export interface PluginAgentPanelProps<
  Params = PluginWorkspacePanelParams,
> extends PluginPanelProps<PluginAgentPanelParams & Params> {
  // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
  /** @deprecated Use the panel registration to select the context. */
  context: "agent";
  // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
  /** @deprecated Read `params.agentId`. */
  agentId: string;
}
export interface PluginFilePanelProps extends PluginPanelProps<PluginFilePanelParams> {
  file: PluginFile;
}

export interface PluginFilePanelContribution<Text extends PluginText = string> {
  id: string;
  title: Text;
  icon: PluginIcon;
  /** Extensions without the dot, case-insensitive, and exact filenames. */
  files: { extensions: readonly string[]; filenames?: readonly string[] };
  /**
   * Minimum width in px when shown in desktop Explorer. Ignored on compact/mobile overlays
   * and capped so the main workspace keeps >= 360px.
   */
  minWidth?: number;
  Component: ComponentType<PluginFilePanelProps>;
}

export interface PluginClientOpenPanelOptions extends PluginOpenPanelOptions {
  workspaceId: string;
  agentId?: string;
}

// COMPAT(pluginSidebarAliases): added in v0.11.0, remove after 2027-03-29
interface PluginClientContextAliases {
  /** @deprecated Use `addScreen`. */
  addSurface(id: string, Component: ComponentType<PluginSurfaceProps>): PluginCleanup;
  /** @deprecated Use `addSidebarHeaderItem`. */
  addSidebarItem(contribution: PluginSidebarContribution<PluginText>): PluginCleanup;
  /** Set a sidebar item's count. Undefined on older hosts; the item still renders without it. */
  setSidebarBadge?(id: string, badge: number | null): void;
}

export interface PluginClientContext extends PluginCommandCapabilities, PluginClientContextAliases {
  readonly i18n: import("./translations.js").PluginI18n;
  /** Controller for this plugin's registered sidebar views and `"default"`. */
  readonly sidebarView: PluginSidebarViewController;
  /** Play a base64-encoded audio file on this client; resolves when playback ends. */
  playAudio(source: { base64: string; mimeType: string }): Promise<void>;
  addSettingsScreen(contribution: PluginSettingsScreenContribution<PluginText>): PluginCleanup;
  addScreen(contribution: PluginScreenContribution<PluginText>): PluginCleanup;
  addSidebarView(contribution: PluginSidebarViewContribution<PluginText>): PluginCleanup;
  addSidebarHeaderItem(contribution: PluginSidebarItemContribution<PluginText>): PluginCleanup;
  addSidebarFooterIcon(contribution: PluginSidebarItemContribution<PluginText>): PluginCleanup;
  addSidebarFooterItem(contribution: PluginSidebarItemContribution<PluginText>): PluginCleanup;
  /**
   * Registers an agent-scoped workspace panel.
   *
   * - **`params`**: optional Zod schema for extra flat `string | number | undefined` fields
   *   alongside required, host-enforced `agentId: string`. When omitted, `params` is `{ agentId }`.
   * - **`identity(params)`**: optional tab-coalescing key over `{ agentId, ...extra }`. Omit to
   *   keep one tab per `agentId`; return a key so tabs with different keys open separately while
   *   same-key opens update `params` in place, bump `revision`, and preserve `tab.state`.
   */
  addAgentPanel<Schema extends PluginPanelParamsSchema>(
    contribution: PluginAgentPanelContribution<PluginText, Schema>,
  ): PluginCleanup;
  /**
   * Registers an agent-scoped workspace panel receiving `{ agentId }` in `params`.
   */
  addAgentPanel(contribution: PluginAgentPanelContribution<PluginText>): PluginCleanup;
  addWorkspaceRowBadgeItem(
    contribution: PluginWorkspaceRowBadgeItemContribution<PluginText>,
  ): PluginCleanup;
  /**
   * Registers a workspace-scoped panel.
   *
   * - **`params`**: optional Zod schema for caller-sent, read-only flat `string | number | undefined`
   *   inputs/hints. Panels whose schema rejects `{}` are omitted from parameterless UI tab launchers.
   * - **`identity(params)`**: optional tab-coalescing key. Omit to keep one tab per workspace;
   *   provide a key so tabs with different keys open separately while same-key opens update
   *   `params` in place, bump `revision`, and preserve `tab.state`.
   */
  addWorkspacePanel<Schema extends PluginPanelParamsSchema>(
    contribution: PluginWorkspacePanelContribution<PluginText, Schema>,
  ): PluginCleanup;
  /**
   * Registers a workspace-scoped panel receiving `{}` in `params`.
   */
  addWorkspacePanel(contribution: PluginWorkspacePanelContribution<PluginText>): PluginCleanup;
  /** Adds an action the user can run by keybinding or Command Center; see `useActionHandler`. */
  addAction(contribution: PluginActionContribution<PluginText>): PluginCleanup;
  /** Adds keys that run one of this plugin's actions. Users can change them in Settings. */
  addKeybinding(contribution: PluginKeybindingContribution): PluginCleanup;
  addCommandCenterItem(
    contribution: PluginCommandCenterItemContribution<PluginText> | PluginCommandCenterActionItem,
  ): PluginCleanup;
  addSlashCommand(contribution: PluginClientSlashCommandContribution<PluginText>): PluginCleanup;
  addMarkdownMatcher(contribution: PluginMarkdownMatcherContribution): PluginCleanup;
  addHeaderButton(
    contribution: PluginHeaderButtonContribution<PluginText>,
  ): PluginButtonRegistration<PluginText>;
  addComposerPill(
    contribution: PluginComposerPillContribution<PluginText>,
  ): PluginButtonRegistration<PluginText>;
  addComposerPillItem(contribution: PluginComposerPillItemContribution<PluginText>): PluginCleanup;
  addAttachmentSource(contribution: PluginAttachmentSourceContribution<PluginText>): PluginCleanup;
  addComposerItem(contribution: PluginComposerItemContribution): PluginCleanup;
  addNewWorkspaceItem(contribution: PluginNewWorkspaceItemContribution): PluginCleanup;
  addTheme(contribution: PluginThemeContribution<PluginText>): PluginCleanup;
  addFilePanel(contribution: PluginFilePanelContribution<PluginText>): PluginCleanup;
  addChatFooterItem(contribution: PluginChatFooterItemContribution): PluginCleanup;
  /** Draws fenced code blocks of the given languages in the Markdown of the plugin's host. */
  addCodeBlockRenderer(contribution: PluginCodeBlockRendererContribution): PluginCleanup;
  addTimelineTransformer<ItemType extends AgentTimelineItem["type"]>(
    contribution: PluginTimelineTransformerContribution<ItemType>,
  ): PluginCleanup;
  addTimelineRenderer<Schema extends ZodType>(
    contribution: PluginTimelineRendererContribution<Schema>,
  ): PluginCleanup;
  onNotificationOpen(handler: PluginNotificationOpenHandler): PluginCleanup;
  addForgeClientProvider(contribution: PluginForgeClientProviderContribution): PluginCleanup;
  /**
   * A handle on a workspace's panes and tabs on this client, for any workspace of the plugin's
   * host. Components use `useWorkspaceLayout`, which returns the same handle.
   */
  workspaceLayout(workspaceId: string): PluginWorkspaceLayout;
  // COMPAT(pluginOpenPanel): added in v0.18.3, remove after 2027-05-01
  /**
   * @deprecated Use `workspaceLayout(workspaceId).open({ panelId }, { placement })`, then
   * `navigation.openWorkspace` when the user is somewhere else.
   */
  openPanel(id: string, options: PluginClientOpenPanelOptions): void;
  /**
   * Subscribes to a plugin subscription on this client's host. Paseo re-subscribes after a
   * reconnect and releases what is left when the plugin stops.
   */
  subscribe<InputSchema extends ZodType, EventSchema extends ZodType>(
    contract: PluginSubscriptionContract<InputSchema, EventSchema>,
    input: PluginWireInput<ZodInput<InputSchema>>,
    onEvent: (event: ZodOutput<EventSchema>) => void,
    options?: PluginSubscribeOptions,
  ): PluginSubscriptionHandle;
}

export type PluginClientContribution = (client: PluginClientContext) => PluginCleanup;

export type PluginWorkspacePanelContribution<
  Text extends PluginText = string,
  Schema extends PluginPanelParamsSchema | undefined = undefined,
> = [Schema] extends [PluginPanelParamsSchema]
  ? PluginWorkspacePanelBase<Text> & {
      // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
      /** @deprecated Omit context. */
      context?: "workspace";
      /**
       * Zod schema validating caller-sent `params` (`Record<string, string | number | undefined>`).
       * Panels that reject `{}` are not offered in parameterless UI tab launchers.
       */
      params: Schema;
      /**
       * Maps validated `params` to a tab-coalescing key. Omit to keep one tab per workspace; any
       * param excluded from the key acts as a retargeting hint that updates `params` and bumps
       * `revision` in place while preserving `tab.state`.
       */
      identity?: (params: Readonly<ZodOutput<Schema>>) => string;
      Component: ComponentType<PluginWorkspacePanelProps<ZodOutput<Schema>>>;
    }
  :
      | (PluginWorkspacePanelBase<Text> & {
          // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
          /** @deprecated Omit context. */
          context?: "workspace";
          params?: undefined;
          /**
           * Maps `params` (`{}`) to a tab-coalescing key. Omit to keep one tab per workspace.
           */
          identity?: (params: Readonly<PluginWorkspacePanelParams>) => string;
          Component: ComponentType<PluginWorkspacePanelProps>;
        })
      | (PluginWorkspacePanelBase<Text> & {
          // COMPAT(pluginAgentPanelAlias): added in v0.13.0, remove after 2027-04-23
          /** @deprecated Register with `addAgentPanel`. */
          context: "agent";
          params?: undefined;
          identity?: undefined;
          Component: ComponentType<PluginAgentPanelProps>;
        });

export type PluginAgentPanelContribution<
  Text extends PluginText = string,
  Schema extends PluginPanelParamsSchema | undefined = undefined,
> = [Schema] extends [PluginPanelParamsSchema]
  ? PluginWorkspacePanelBase<Text> & {
      /**
       * Zod schema for extra caller-sent `params` (`Record<string, string | number | undefined>`)
       * alongside host-enforced `agentId: string`.
       */
      params: Schema;
      /**
       * Maps validated `params` (including `agentId`) to a tab-coalescing key. Omit to keep one
       * tab per `agentId`; any param excluded from the key acts as a retargeting hint that updates
       * `params` and bumps `revision` in place while preserving `tab.state`.
       */
      identity?: (params: Readonly<PluginAgentPanelParams & ZodOutput<Schema>>) => string;
      Component: ComponentType<PluginAgentPanelProps<ZodOutput<Schema>>>;
    }
  : PluginWorkspacePanelBase<Text> & {
      params?: undefined;
      /**
       * Maps `params` (`{ agentId }`) to a tab-coalescing key. Omit to keep one tab per `agentId`.
       */
      identity?: (params: Readonly<PluginAgentPanelParams>) => string;
      Component: ComponentType<PluginAgentPanelProps>;
    };

export interface PluginSettingsScreenContribution<Text extends PluginText = string> {
  id: string;
  title: Text;
  icon: PluginIcon;
  Component: ComponentType<PluginSurfaceProps>;
}

/** The screen header's title: fixed, or derived from the params the screen was opened with. */
export type PluginScreenTitle<Text extends PluginText = string> =
  | Text
  | ((params: PluginScreenParams) => Text);

export interface PluginScreenContribution<Text extends PluginText = string> {
  id: string;
  title: PluginScreenTitle<Text>;
  Component: ComponentType<PluginScreenProps>;
}

export interface PluginSurfaceContribution {
  id: string;
  Component: ComponentType<PluginSurfaceProps>;
}

/** @deprecated Use `PluginSidebarItemContribution` with `addSidebarHeaderItem`. */
export interface PluginSidebarContribution<Text extends PluginText = string> {
  id: string;
  title: Text;
  icon: PluginIcon;
  surface: string;
  /** Count beside the item. Zero and undefined render nothing. */
  badge?: number;
}

/** A per-agent surface at the bottom of the scrolling chat, before Paseo's turn status. */
export interface PluginChatFooterItemProps extends PluginSurfaceProps {
  /** The agent's workspace. Undefined when the agent has none here, and on older apps. */
  readonly workspaceId?: string;
  agentId: string;
  openScreen(input: PluginOpenScreenInput): void;
}

export interface PluginChatFooterItemContribution {
  id: string;
  Component: ComponentType<PluginChatFooterItemProps>;
}

/** Where the Markdown holding a code block is shown. */
export type PluginCodeBlockContext =
  | { context: "global" }
  | { context: "workspace"; workspaceId: string }
  | { context: "agent"; workspaceId: string; agentId: string };

export type PluginCodeBlockRenderInput = PluginHostProps &
  PluginCodeBlockContext & {
    /** The text between the fence lines, without the final line ending. */
    code: string;
    /** The first word of the fence's info string, lowercase. */
    language: string;
    /** `"streaming"` while this block is still being written. */
    phase: "streaming" | "complete";
    /**
     * Whether the line that closes the fence is in the Markdown. A block without one can still be
     * `"complete"`: its message, or the quote or list item around it, ended first.
     */
    closed: boolean;
    /**
     * `"streaming"` until the message around the block has finished and its text has stopped
     * appearing. Paseo can shorten a very long message, and then the rest is not on screen.
     * Always `"complete"` in Markdown that does not stream, such as a file preview.
     */
    messagePhase: "streaming" | "complete";
  };

export interface PluginCodeBlockRendererContribution {
  id: string;
  /** The fence languages to draw. Matched without regard to case. */
  languages: readonly string[];
  /**
   * Returns the element shown in place of the code block, or `null` or `undefined` to leave it to
   * the next renderer and then the normal code block. A plain function, not a component: call hooks
   * in the component it returns.
   */
  render(input: PluginCodeBlockRenderInput): ReactElement | null | undefined;
}

export type PluginTimelineTransformerContribution<
  ItemType extends AgentTimelineItem["type"] = AgentTimelineItem["type"],
> = ItemType extends AgentTimelineItem["type"]
  ? {
      id: string;
      query: {
        itemType: ItemType;
      };
      transform(input: {
        item: Extract<AgentTimelineItem, { type: ItemType }>;
        phase: "streaming" | "complete";
      }): PluginTimelineTransformResult | undefined;
    }
  : never;

export interface PluginTimelineItemProps<Data = unknown> extends PluginSurfaceProps {
  /** The agent's workspace. Undefined when the agent has none here, and on older apps. */
  readonly workspaceId?: string;
  agentId: string;
  /** Opens one of this plugin's screens. Undefined on older apps. */
  readonly openScreen?: (input: PluginOpenScreenInput) => void;
  item: {
    type: "plugin";
    kind: string;
    version: number;
    data: Data;
  };
  timestamp: Date;
}

export interface PluginTimelineRendererContribution<Schema extends ZodType = ZodType> {
  kind: string;
  version: number;
  schema: Schema;
  Component: ComponentType<PluginTimelineItemProps<ZodOutput<Schema>>>;
}

export interface PluginNotifier {
  /** Confirms an action the user just took. */
  success(message: string): void;
  info(message: string): void;
  error(message: string): void;
}

export interface PluginCommandCapabilities {
  paseo: PluginPaseoApi;
  /** Transient app-level feedback. Undefined on older hosts; skip the message when absent. */
  notify?: PluginNotifier;
  rpc<InputSchema extends ZodType, OutputSchema extends ZodType>(
    contract: PluginRpcContract<InputSchema, OutputSchema>,
    input: PluginWireInput<ZodInput<InputSchema>>,
  ): Promise<ZodOutput<OutputSchema>>;
  openScreen(input: PluginOpenScreenInput): void;
  /** The composers `selector` names, whether or not their tabs are open; see `useComposers`. */
  composers(selector: PluginComposerSelector): readonly PluginComposer[];
  /** @deprecated Use `openScreen`. */
  openSurface(id: string): void;
  openSettings(id: string): void;
  /**
   * Mounts `Component` over the page the user is on, without navigating. Undefined on older
   * hosts. See `PluginOverlayProps`.
   */
  openOverlay?(Component: ComponentType<PluginOverlayProps>): PluginOverlayHandle;
}

export interface PluginGlobalCommandContext extends PluginCommandCapabilities {
  context: "global";
}

export interface PluginWorkspaceCommandContext extends PluginCommandCapabilities {
  context: "workspace";
  workspace: PluginWorkspaceSnapshot;
  /** The panes and tabs of `workspace`. */
  workspaceLayout: PluginWorkspaceLayout;
  // COMPAT(pluginOpenPanel): added in v0.18.3, remove after 2027-05-01
  /** @deprecated Use `workspaceLayout.open({ panelId }, { placement })`. */
  openPanel(id: string, options?: PluginOpenPanelOptions): void;
}

export interface PluginAgentCommandContext extends PluginCommandCapabilities {
  context: "agent";
  workspace: PluginWorkspaceSnapshot;
  agent: PluginAgentSnapshot;
  /** The panes and tabs of `workspace`. */
  workspaceLayout: PluginWorkspaceLayout;
  // COMPAT(pluginOpenPanel): added in v0.18.3, remove after 2027-05-01
  /**
   * @deprecated Use `workspaceLayout.open({ panelId }, { placement })`. An agent panel takes
   * `params: { agentId: agent.id }`.
   */
  openPanel(id: string, options?: PluginOpenPanelOptions): void;
}

interface PluginCommandCenterItemBase<Text extends PluginText = string> {
  id: string;
  title: Text;
  icon: PluginIcon;
  keywords?: readonly string[];
  /**
   * Default keybinding, in Paseo's combo grammar: modifiers `Mod`, `Cmd`, `Ctrl`, `Alt`, `Shift`
   * joined to one key with `+` ("Mod+Shift+T"), chords separated by a space. Ignored by hosts that
   * do not support it, and by any host where a built-in shortcut already claims the keys.
   */
  shortcut?: string;
}

/**
 * A Command Center row that runs one of the plugin's actions. It shows the action's title, icon and
 * keys, and appears where the action's `context` can run.
 */
export interface PluginCommandCenterActionItem {
  id: string;
  /** The id of an action this plugin added. */
  action: string;
  keywords?: readonly string[];
}

export type PluginCommandCenterItemContribution<Text extends PluginText = string> =
  | (PluginCommandCenterItemBase<Text> & {
      context: "global";
      onSelect(context: PluginGlobalCommandContext): void | Promise<void>;
    })
  | (PluginCommandCenterItemBase<Text> & {
      context: "workspace";
      onSelect(context: PluginWorkspaceCommandContext): void | Promise<void>;
    })
  | (PluginCommandCenterItemBase<Text> & {
      context: "agent";
      onSelect(context: PluginAgentCommandContext): void | Promise<void>;
    });

interface PluginClientSlashCommandBase<Text extends PluginText = string> {
  name: string;
  description: Text;
  argumentHint: Text;
}

export type PluginClientSlashCommandContribution<Text extends PluginText = string> =
  | (PluginClientSlashCommandBase<Text> & {
      context: "workspace";
      onSubmit(context: PluginWorkspaceCommandContext & { args: string }): void | Promise<void>;
    })
  | (PluginClientSlashCommandBase<Text> & {
      context: "agent";
      onSubmit(context: PluginAgentCommandContext & { args: string }): void | Promise<void>;
    });

/** How a matched run of text looks. Any style replaces the link color and underline. */
export interface PluginMarkdownMatcherStyle {
  color?: keyof PluginTheme["colors"];
  backgroundColor?: keyof PluginTheme["colors"];
  underline?: boolean;
}

export type PluginMarkdownMatcherPressContext = (
  | PluginGlobalCommandContext
  | PluginWorkspaceCommandContext
  | PluginAgentCommandContext
) & {
  match: { text: string };
};

/** Makes text that matches `pattern` pressable wherever the app renders this host's Markdown. */
export interface PluginMarkdownMatcherContribution {
  id: string;
  /** A portable subset of `RegExp`; registration throws for anything outside it. */
  pattern: RegExp;
  style?: PluginMarkdownMatcherStyle;
  onPress(context: PluginMarkdownMatcherPressContext): void | Promise<void>;
}

export type SettingsState<Schema extends ZodType> = (
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "invalid"; error: string; revision: string }
  | { status: "ready"; values: ZodOutput<Schema>; revision: string }
) & {
  saving: boolean;
  saveError: string | null;
  /** Save an entire document against the revision currently displayed. Never throws. */
  save(values: ZodOutput<Schema>, revision: string): Promise<boolean>;
  reset(): Promise<boolean>;
  reload(): Promise<void>;
};
