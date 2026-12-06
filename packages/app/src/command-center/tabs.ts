/**
 * The command center's root tabs, in the order Tab walks them. All shows every kind of top-level
 * result; Workspaces and Actions focus on one kind. Messages searches what was written in every
 * session on the hosts, which All leaves out: it asks each host to read its stored chats.
 * Scoped lists like Search files and Switch model open as sub-lists rather than tabs.
 */
const COMMAND_CENTER_TABS = ["all", "workspaces", "messages", "actions"] as const;

export type CommandCenterTab = (typeof COMMAND_CENTER_TABS)[number];

/** The tabs on offer, in the order Tab walks them. */
export function availableCommandCenterTabs(): readonly CommandCenterTab[] {
  return COMMAND_CENTER_TABS;
}

/** The tab to show for a requested one: itself when on offer, otherwise All. */
export function resolveCommandCenterTab(
  requested: CommandCenterTab,
  available: readonly CommandCenterTab[],
): CommandCenterTab {
  return available.includes(requested) ? requested : "all";
}

/** The available tab after (or before) `tab`, wrapping at either end. */
export function rotateCommandCenterTab(
  tab: CommandCenterTab,
  direction: "next" | "previous",
  available: readonly CommandCenterTab[],
): CommandCenterTab {
  const index = available.indexOf(tab);
  const delta = direction === "next" ? 1 : -1;
  const count = available.length;
  return available[(index + delta + count) % count];
}
