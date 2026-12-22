import type { ComponentType } from "react";
import Settings from "lucide-react-native/icons/settings";
import Palette from "lucide-react-native/icons/palette";
import Server from "lucide-react-native/icons/server";
import Boxes from "lucide-react-native/icons/boxes";
import Keyboard from "lucide-react-native/icons/keyboard";
import Info from "lucide-react-native/icons/info";
import Bell from "lucide-react-native/icons/bell";
import FolderOpen from "lucide-react-native/icons/folder-open";
import FolderGit2 from "lucide-react-native/icons/folder-git-2";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import Smartphone from "lucide-react-native/icons/smartphone";
import Sparkles from "lucide-react-native/icons/sparkles";
import Mic from "lucide-react-native/icons/mic";
import Blocks from "lucide-react-native/icons/blocks";
import PanelLeft from "lucide-react-native/icons/panel-left";
import MessageSquare from "lucide-react-native/icons/message-square";
import Layers from "lucide-react-native/icons/layers";
import Laptop from "lucide-react-native/icons/laptop";
import Cable from "lucide-react-native/icons/cable";
import { isWeb } from "@/constants/platform";
import { builtinSidebarNavIcon } from "@/sidebar-nav";
import type { HostSectionSlug, SettingsSectionSlug } from "@/utils/host-routes";

export interface SidebarSectionItem {
  id: SettingsSectionSlug;
  labelKey: string;
  icon: ComponentType<{ size: number; color: string }>;
  desktopOnly?: boolean;
  webOnly?: boolean;
  hardwareKeyboardOnly?: boolean;
}

export const SIDEBAR_SECTION_ITEMS: SidebarSectionItem[] = [
  { id: "general", labelKey: "settings.sections.general", icon: Settings },
  { id: "hosts", labelKey: "settings.sections.hosts", icon: Laptop },
  {
    id: "appearance",
    labelKey: "settings.sections.appearance",
    icon: Palette,
  },
  {
    id: "sidebar",
    labelKey: "settings.sections.sidebar",
    icon: PanelLeft,
  },
  { id: "chat", labelKey: "settings.sections.chatAndPanes", icon: MessageSquare },
  {
    id: "shortcuts",
    labelKey: "settings.sections.shortcuts",
    icon: Keyboard,
    hardwareKeyboardOnly: true,
  },
  {
    id: "notifications",
    labelKey: "settings.sections.notifications",
    icon: Bell,
  },
  { id: "about", labelKey: "settings.sections.about", icon: Info },
];

export function isSectionAvailable(
  item: SidebarSectionItem,
  isDesktopApp: boolean,
  hardwareKeyboardPresent: boolean,
): boolean {
  if (item.hardwareKeyboardOnly && !hardwareKeyboardPresent) return false;
  return (!item.desktopOnly || isDesktopApp) && (!item.webOnly || isWeb);
}

export interface HostSectionItem {
  id: HostSectionSlug;
  labelKey: string;
  icon: ComponentType<{ size: number; color: string }>;
}

export const HOST_SECTION_ITEMS: HostSectionItem[] = [
  { id: "providers", labelKey: "settings.hostSections.providers", icon: Boxes },
  { id: "agent-profiles", labelKey: "settings.hostSections.agentProfiles", icon: Layers },
  { id: "tools", labelKey: "settings.hostSections.tools", icon: Sparkles },
  { id: "projects", labelKey: "settings.projects", icon: FolderOpen },
  { id: "workspaces", labelKey: "settings.hostSections.workspaces", icon: FolderGit2 },
  { id: "voice", labelKey: "settings.hostSections.voice", icon: Mic },
  {
    id: "usage",
    labelKey: "settings.hostSections.usage",
    icon: builtinSidebarNavIcon("usage"),
  },
  { id: "terminals", labelKey: "settings.hostSections.terminals", icon: SquareTerminal },
  { id: "plugins", labelKey: "settings.hostSections.plugins", icon: Blocks },
  { id: "devices", labelKey: "devices.title", icon: Smartphone },
  { id: "mcp-server", labelKey: "mcpServer.title", icon: Cable },
  { id: "daemon", labelKey: "settings.hostSections.daemon", icon: Server },
];
