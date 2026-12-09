import type { PluginSidebarNavItem, SidebarNavItem } from "./model";

/** A row of the phone sidebar's More sheet that comes from the user's sidebar items. */
export type PhoneMoreItem =
  | { kind: "archived" }
  | { kind: "schedules" }
  | { kind: "plugin"; item: PluginSidebarNavItem };

/**
 * Where the sidebar's items go on a phone. New workspace and Search are the floating controls and
 * always show, so they are not data. The More sheet's fixed tail (Add project, Hosts, Help and
 * support, Settings) is not data either.
 */
export interface PhonePlacement {
  /** The usage summary leads the list. Off, the More sheet's tail starts with a Usage row. */
  usage: boolean;
  /** Plugin header items, in the user's order, visible ones only. */
  plugins: PluginSidebarNavItem[];
  /** The More sheet's rows above its fixed tail, in order. */
  more: PhoneMoreItem[];
}

export function placeSidebarNavItemsForPhone(
  header: readonly SidebarNavItem<"header">[],
  footer: readonly SidebarNavItem<"footer">[],
): PhonePlacement {
  const visibleHeader = header.filter((item) => item.visible);
  const visibleFooter = footer.filter((item) => item.visible);
  const usage = visibleFooter.some((item) => item.kind === "builtin" && item.id === "usage");
  const schedules = visibleHeader.some(
    (item) => item.kind === "builtin" && item.id === "schedules",
  );
  const more: PhoneMoreItem[] = [{ kind: "archived" }];
  if (schedules) more.push({ kind: "schedules" });
  for (const item of visibleFooter) {
    if (item.kind === "plugin") more.push({ kind: "plugin", item });
  }
  return {
    usage,
    plugins: visibleHeader.filter((item) => item.kind === "plugin"),
    more,
  };
}
