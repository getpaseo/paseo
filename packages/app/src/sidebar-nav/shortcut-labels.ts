import type { TFunction } from "i18next";
import type { IconSource } from "@/components/ui/icon";
import { pluginIconComponent } from "@/plugins/icons";
import { builtinSidebarNavIcon } from "./model";
import type { PhoneShortcut } from "./phone-shortcuts";

export const phoneActions = {
  hosts: {
    icon: "hosts",
    label: "sidebar.actions.hosts",
    testID: "sidebar-hosts-trigger",
  },
  settings: {
    icon: "settings",
    label: "sidebar.actions.settings",
    testID: "sidebar-settings",
  },
  usage: {
    icon: builtinSidebarNavIcon("usage"),
    label: "sidebar.footer.usage",
    testID: "sidebar-usage-icon",
  },
  archived: {
    icon: "archive",
    label: "sidebar.archived.title",
    testID: "sidebar-more-archived",
  },
  schedules: {
    icon: builtinSidebarNavIcon("schedules"),
    label: "sidebar.sections.schedules",
    testID: "sidebar-schedules",
  },
  plugins: {
    icon: "plugins",
    label: "sidebar.plugins.title",
    testID: "sidebar-plugins",
  },
  "add-project": {
    icon: "add-project",
    label: "sidebar.actions.addProject",
    testID: "sidebar-add-project",
  },
} as const;

export function shortcutLabel(t: TFunction, row: PhoneShortcut) {
  return row.kind === "action" ? t(phoneActions[row.key].label) : row.item.group.title;
}
export function shortcutIcon(row: PhoneShortcut): IconSource {
  if (row.kind === "action") return phoneActions[row.key].icon;
  return row.item.group.kind === "legacy" ? pluginIconComponent(row.item.group.icon) : "plugins";
}
