import type { PluginLinkHoverCardContribution } from "@getpaseo/plugin/client";

/** A registered link hover card. Its pattern is a copy without the flags that make `test` stateful. */
export interface PluginLinkHoverCard {
  id: string;
  pattern: RegExp;
  Card: PluginLinkHoverCardContribution["Card"];
}

/** Throws what the plugin author has to change. `id` and `Card` are already checked. */
export function parsePluginLinkHoverCard(
  id: string,
  contribution: PluginLinkHoverCardContribution,
): PluginLinkHoverCard {
  if (!(contribution.pattern instanceof RegExp)) {
    throw new Error(`Link hover card "${id}": pattern must be a RegExp`);
  }
  const { source, flags } = contribution.pattern;
  return {
    id,
    pattern: new RegExp(source, flags.replace(/[gy]/g, "")),
    Card: contribution.Card,
  };
}
