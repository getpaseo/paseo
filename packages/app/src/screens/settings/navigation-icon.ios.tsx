import { Icon, type IconName } from "@/components/ui/icon";
import { ICON_SIZE } from "@/styles/theme";
import type { SettingsNavigationIconProps } from "./navigation-icon";

const symbols = {
  general: "settings",
  hosts: "desktopcomputer",
  appearance: "appearance",
  sidebar: "sidebar-left",
  chat: "chat",
  shortcuts: "keyboard",
  notifications: "notifications",
  about: "about",
  providers: "providers",
  "agent-profiles": "profiles",
  tools: "tools",
  projects: "projects",
  workspaces: "workspaces",
  voice: "voice",
  usage: "usage-chart",
  terminals: "terminal",
  plugins: "plugins",
  devices: "devices",
  "mcp-server": "network",
  daemon: "hosts",
} satisfies Record<SettingsNavigationIconProps["section"], IconName>;

export function SettingsNavigationIcon({ section }: SettingsNavigationIconProps) {
  return <Icon name={symbols[section]} size={ICON_SIZE.lg} tone="foreground" />;
}
