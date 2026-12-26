import { readCustomCommand } from "./custom-command";
import { readBaseProviderId } from "./instance";

/** An action in a provider's menu, with what it takes to run it. */
export type ProviderMenuItem =
  | { kind: "checkAgain" }
  /** A copy of the provider this one is built on. */
  | { kind: "duplicate"; baseId: string }
  | { kind: "rename" }
  | { kind: "editCommand" }
  | { kind: "diagnostic" }
  | { kind: "docs"; url: string }
  /** Turns the provider on or off, to what `enabled` says. */
  | { kind: "setEnabled"; enabled: boolean }
  | { kind: "remove" };

/**
 * The actions in a provider's menu, in the order they show. `standing` decides whether the provider
 * is there at all, and shows apart from the rest.
 */
export function readProviderMenuItems({
  entry,
  configured,
  installed,
  enabled,
  duplicates,
  renamable,
  removable,
}: {
  entry: { provider: string; extends?: string; docsUrl?: string };
  /** The host's provider config, or null until it has loaded. */
  configured: Record<string, { extends?: string; command?: string[] }> | null;
  /** Its program is on the host. Without one there is nothing to turn on. */
  installed: boolean;
  enabled: boolean;
  /** The host can make duplicates. */
  duplicates: boolean;
  /** The provider's name and description can be edited. */
  renamable: boolean;
  /** Config owns the provider, so Remove can delete it. */
  removable: boolean;
}): { actions: ProviderMenuItem[]; standing: ProviderMenuItem[] } {
  const actions: ProviderMenuItem[] = [{ kind: "checkAgain" }];
  const baseId = duplicates && configured ? readBaseProviderId(entry, configured) : null;
  if (baseId !== null) actions.push({ kind: "duplicate", baseId });
  if (renamable) actions.push({ kind: "rename" });
  if (configured && readCustomCommand(entry.provider, configured)) {
    actions.push({ kind: "editCommand" });
  }
  actions.push({ kind: "diagnostic" });
  if (entry.docsUrl) actions.push({ kind: "docs", url: entry.docsUrl });
  const standing: ProviderMenuItem[] = [];
  if (installed) standing.push({ kind: "setEnabled", enabled: !enabled });
  if (removable) standing.push({ kind: "remove" });
  return { actions, standing };
}
