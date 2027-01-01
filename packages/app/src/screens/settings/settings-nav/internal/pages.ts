import type { ComponentType } from "react";
import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import Bell from "lucide-react-native/icons/bell";
import Blocks from "lucide-react-native/icons/blocks";
import Boxes from "lucide-react-native/icons/boxes";
import Cable from "lucide-react-native/icons/cable";
import FolderGit2 from "lucide-react-native/icons/folder-git-2";
import FolderOpen from "lucide-react-native/icons/folder-open";
import Info from "lucide-react-native/icons/info";
import Keyboard from "lucide-react-native/icons/keyboard";
import Layers from "lucide-react-native/icons/layers";
import Link from "lucide-react-native/icons/link";
import MessageSquare from "lucide-react-native/icons/message-square";
import Mic from "lucide-react-native/icons/mic";
import Palette from "lucide-react-native/icons/palette";
import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import Smartphone from "lucide-react-native/icons/smartphone";
import Sparkles from "lucide-react-native/icons/sparkles";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import { lucideIcon } from "@/components/ui/icon";
import { useHardwareKeyboardPresent } from "@/keyboard";
import { isAppPageAvailable } from "@/navigation/settings-presentation/settings-place";
import { useHostFeature } from "@/runtime/host-features";
import { builtinSidebarNavIcon } from "@/sidebar-nav";
import type { HostSectionSlug, SettingsSectionSlug } from "@/utils/host-routes";

export type NavIcon = ComponentType<{ size: number; color: string }>;

export const APP_PAGE_LABEL_KEYS: Record<SettingsSectionSlug, string> = {
  general: "settings.sections.general",
  appearance: "settings.sections.appearance",
  sidebar: "settings.sections.sidebar",
  chat: "settings.sections.chatAndPanes",
  shortcuts: "settings.sections.shortcuts",
  notifications: "settings.sections.notifications",
  about: "settings.sections.about",
};

export const HOST_PAGE_LABEL_KEYS: Record<HostSectionSlug, string> = {
  connection: "settings.hostSections.connection",
  providers: "settings.hostSections.providers",
  "agent-profiles": "settings.hostSections.agentProfiles",
  tools: "settings.hostSections.tools",
  projects: "settings.projects",
  workspaces: "settings.hostSections.workspaces",
  voice: "settings.hostSections.voice",
  usage: "settings.hostSections.usage",
  terminals: "settings.hostSections.terminals",
  plugins: "settings.hostSections.plugins",
  devices: "devices.title",
  "mcp-server": "mcpServer.title",
  daemon: "settings.hostSections.daemon",
};

interface NavPage<Id> {
  id: Id;
  icon: NavIcon;
}

const APP_PAGES: readonly NavPage<SettingsSectionSlug>[] = [
  { id: "general", icon: Settings },
  { id: "appearance", icon: Palette },
  { id: "sidebar", icon: lucideIcon("sidebar-left") },
  { id: "chat", icon: MessageSquare },
  { id: "shortcuts", icon: Keyboard },
  { id: "notifications", icon: Bell },
  { id: "about", icon: Info },
];

/** What this app keeps about a host. */
export const CONNECTION_PAGE: NavPage<HostSectionSlug> = { id: "connection", icon: Link };

/** Top-level jump to the all-hosts Plugins screen shown below Hosts. */
export const PLUGINS_SHORTCUT = {
  labelKey: "settings.hostSections.plugins",
  icon: Blocks,
  trailingIcon: ArrowUpRight,
  testID: "settings-plugins",
} as const;

/** The pages the host itself answers for. */
const DAEMON_PAGES: readonly NavPage<HostSectionSlug>[] = [
  { id: "providers", icon: Boxes },
  { id: "agent-profiles", icon: Layers },
  { id: "tools", icon: Sparkles },
  { id: "projects", icon: FolderOpen },
  { id: "workspaces", icon: FolderGit2 },
  { id: "voice", icon: Mic },
  { id: "usage", icon: lucideIcon(builtinSidebarNavIcon("usage")) },
  { id: "terminals", icon: SquareTerminal },
  { id: "devices", icon: Smartphone },
  { id: "mcp-server", icon: Cable },
  { id: "daemon", icon: Server },
];

export function useIsAppPageAvailable(): (page: SettingsSectionSlug) => boolean {
  const hasKeyboard = useHardwareKeyboardPresent();
  return (page) => isAppPageAvailable(page, hasKeyboard);
}

export function useAppPages(): readonly NavPage<SettingsSectionSlug>[] {
  const isAvailable = useIsAppPageAvailable();
  return APP_PAGES.filter(({ id }) => isAvailable(id));
}

export function useDaemonPages(serverId: string): readonly NavPage<HostSectionSlug>[] {
  const supportsMcpServer = useHostFeature(serverId, "mcpServer");
  return DAEMON_PAGES.filter(({ id }) => id !== "mcp-server" || supportsMcpServer);
}
