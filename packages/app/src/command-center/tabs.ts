/** The root tabs, in the order Tab walks them. Scoped lists such as Search files open separately. */
const COMMAND_CENTER_TABS = ["all", "workspaces", "projects", "archived", "actions"] as const;

export type CommandCenterTab = (typeof COMMAND_CENTER_TABS)[number];

const TABS_WITHOUT_PROJECTS = COMMAND_CENTER_TABS.filter((tab) => tab !== "projects");

export function availableCommandCenterTabs(canRevealProjects = true): readonly CommandCenterTab[] {
  return canRevealProjects ? COMMAND_CENTER_TABS : TABS_WITHOUT_PROJECTS;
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
