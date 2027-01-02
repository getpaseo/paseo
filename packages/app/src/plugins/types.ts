import type { PluginText } from "@getpaseo/plugin/client";
import type { PaseoApi } from "@getpaseo/client";
import type { QueryClient } from "@tanstack/react-query";
import type { PluginRequirements } from "@getpaseo/protocol/messages";
import type { PluginMarkdownMatcher } from "./markdown-matchers/contribution";
import type {
  PluginAttachmentSourceContribution as SDKPluginAttachmentSourceContribution,
  PluginCleanup,
  PluginThemeContribution as SDKPluginThemeContribution,
} from "@getpaseo/plugin";
import type {
  PluginAgentPanelParams,
  PluginAgentPanelProps,
  PluginFilePanelContribution as SDKPluginFilePanelContribution,
  PluginCommandCenterActionItem,
  PluginCommandCenterItemContribution as SDKPluginCommandCenterItemContribution,
  PluginClientSlashCommandContribution as SDKPluginClientSlashCommandContribution,
  PluginAssistantSelectionActionContribution as SDKPluginAssistantSelectionActionContribution,
  PluginComposerItemContribution,
  PluginNewWorkspaceItemContribution,
  PluginComposerPillContribution as SDKPluginComposerPillContribution,
  PluginComposerPillItemContribution as SDKPluginComposerPillItemContribution,
  PluginSidebarContribution as SDKPluginSidebarContribution,
  PluginSidebarViewContribution,
  PluginSidebarItemContribution as SDKPluginSidebarItemContribution,
  PluginWorkspaceRowBadgeItemContribution as SDKPluginWorkspaceRowBadgeItemContribution,
  PluginScreenContribution as SDKPluginScreenContribution,
  PluginSettingsScreenContribution as SDKPluginSettingsScreenContribution,
  PluginChatFooterItemContribution,
  PluginCodeBlockRendererContribution,
  PluginTimelineRendererContribution,
  PluginTimelineTransformerContribution,
  PluginNotificationOpenHandler,
  PluginIcon,
  PluginActionContribution,
  PluginPanelLocation,
  PluginPanelParamsSchema,
  PluginPanelTargetParams,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import type { ComponentType } from "react";

type PluginFilePanelContribution = SDKPluginFilePanelContribution<PluginText>;
type PluginAttachmentSourceContribution = SDKPluginAttachmentSourceContribution<PluginText>;
type PluginThemeContribution = SDKPluginThemeContribution<PluginText>;
type PluginCommandCenterItemContribution =
  | SDKPluginCommandCenterItemContribution<PluginText>
  | PluginCommandCenterActionItem;
type PluginClientSlashCommandContribution = SDKPluginClientSlashCommandContribution<PluginText>;
type PluginAssistantSelectionActionContribution =
  SDKPluginAssistantSelectionActionContribution<PluginText>;
type PluginComposerPillContribution = SDKPluginComposerPillContribution<PluginText>;
type PluginComposerPillItemContribution = SDKPluginComposerPillItemContribution<PluginText>;
type PluginSidebarContribution = SDKPluginSidebarContribution<PluginText>;
type PluginSidebarItemContribution = SDKPluginSidebarItemContribution<PluginText> & {
  presentation?: "icon";
};
type PluginWorkspaceRowBadgeItemContribution =
  SDKPluginWorkspaceRowBadgeItemContribution<PluginText>;
type PluginScreenContribution = SDKPluginScreenContribution<PluginText>;
type PluginSettingsScreenContribution = SDKPluginSettingsScreenContribution<PluginText>;
export type PluginWorkspacePanelContribution =
  | {
      id: string;
      title: PluginText;
      icon: PluginIcon;
      context: "workspace";
      locations?: readonly PluginPanelLocation[];
      minWidth?: number;
      paramsSchema?: PluginPanelParamsSchema;
      identity?: (params: PluginPanelTargetParams) => string;
      Component: ComponentType<PluginWorkspacePanelProps<PluginPanelTargetParams>>;
    }
  | {
      id: string;
      title: PluginText;
      icon: PluginIcon;
      context: "agent";
      locations?: readonly PluginPanelLocation[];
      minWidth?: number;
      paramsSchema?: PluginPanelParamsSchema;
      identity?: (params: PluginAgentPanelParams & PluginPanelTargetParams) => string;
      Component: ComponentType<PluginAgentPanelProps<PluginPanelTargetParams>>;
    };

export type PluginSidebarSection = "header" | "footer";

export type EvaluatedPluginWorkspacePanelContribution = PluginWorkspacePanelContribution & {
  locations: readonly PluginPanelLocation[];
};

/** An `addAction` registration, with a bare id and a validated icon. */
export type PluginActionEntry = PluginActionContribution<PluginText>;

/** An `addKeybinding` registration, with bare ids and its default id filled in. */
export interface PluginKeybindingEntry {
  id: string;
  action: string;
  combo: string;
  /** A bare scope name from `when: { scope }`. */
  scope?: string;
}

export interface EvaluatedPlugin {
  id: string;
  cleanup: PluginCleanup;
  surfaces: PluginScreenContribution[];
  settingsScreens: PluginSettingsScreenContribution[];
  sidebarViews: PluginSidebarViewContribution<PluginText>[];
  sidebarItems: Record<PluginSidebarSection, PluginSidebarItemContribution[]>;
  // COMPAT(pluginSidebarAliases): added in v0.11.0, remove after 2027-03-29
  /** `addSidebarItem` registrations, so `/plugin/<id>/sidebar/<item>` routes keep resolving. */
  legacySidebarItems: PluginSidebarContribution[];
  workspaceRowBadgeItems: PluginWorkspaceRowBadgeItemContribution[];
  filePanels: PluginFilePanelContribution[];
  composerItems: PluginComposerItemContribution[];
  composerPillItems: PluginComposerPillItemContribution[];
  newWorkspaceItems: PluginNewWorkspaceItemContribution[];
  workspacePanels: EvaluatedPluginWorkspacePanelContribution[];
  actions: PluginActionEntry[];
  keybindings: PluginKeybindingEntry[];
  commandCenterItems: PluginCommandCenterItemContribution[];
  clientSlashCommands: PluginClientSlashCommandContribution[];
  assistantSelectionActions: PluginAssistantSelectionActionContribution[];
  attachmentSources: PluginAttachmentSourceContribution[];
  themes: PluginThemeContribution[];
  chatFooterItems: PluginChatFooterItemContribution[];
  codeBlockRenderers: PluginCodeBlockRendererContribution[];
  markdownMatchers: PluginMarkdownMatcher[];
  timelineTransformers: PluginTimelineTransformerContribution[];
  timelineRenderers: PluginTimelineRendererContribution[];
  notificationOpenHandlers: PluginNotificationOpenHandler[];
}

export interface InstalledPlugin extends EvaluatedPlugin {
  lifetime: AbortController;
  /** Immutable presentation locale, refreshed without replacing the installation lifetime. */
  locale: string;
  i18n: import("@getpaseo/plugin/client/host").PluginTranslationRuntime;
  /** The plugin's one Paseo client, `usePaseo()` in every surface; disposed at teardown. */
  paseo: PaseoApi;
  /** Calls one of the plugin's server RPC methods on its host. */
  invoke(method: string, input: unknown): Promise<unknown>;
  /** Subscribes to one of the plugin's server subscriptions; released with the lifetime. */
  subscribe: import("@getpaseo/plugin/client/host").PluginSubscribe;
  serverId: string;
  requirements?: PluginRequirements;
  clientBundle: string;
  queryClient: QueryClient;
}

export type {
  PluginAssistantSelectionActionContribution,
  PluginFilePanelContribution,
  PluginAttachmentSourceContribution,
  PluginCommandCenterItemContribution,
  PluginClientSlashCommandContribution,
  PluginComposerItemContribution,
  PluginNewWorkspaceItemContribution,
  PluginComposerPillContribution,
  PluginComposerPillItemContribution,
  PluginSidebarContribution,
  PluginSidebarItemContribution,
  PluginWorkspaceRowBadgeItemContribution,
  PluginScreenContribution,
  PluginSettingsScreenContribution,
  PluginThemeContribution,
  PluginTimelineRendererContribution,
  PluginTimelineTransformerContribution,
  PluginNotificationOpenHandler,
};
