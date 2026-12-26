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
  | { kind: "remove" };

/** The actions in a provider's menu, in the order they show. */
export function readProviderMenuItems({
  entry,
  configured,
  duplicates,
  renamable,
  removable,
}: {
  entry: { provider: string; extends?: string; docsUrl?: string };
  /** The host's provider config, or null until it has loaded. */
  configured: Record<string, { extends?: string; command?: string[] }> | null;
  /** The host can make duplicates. */
  duplicates: boolean;
  /** The provider's name and description can be edited. */
  renamable: boolean;
  /** Config owns the provider, so Remove can delete it. */
  removable: boolean;
}): ProviderMenuItem[] {
  const items: ProviderMenuItem[] = [{ kind: "checkAgain" }];
  const baseId = duplicates && configured ? readBaseProviderId(entry, configured) : null;
  if (baseId !== null) items.push({ kind: "duplicate", baseId });
  if (renamable) items.push({ kind: "rename" });
  if (configured && readCustomCommand(entry.provider, configured)) {
    items.push({ kind: "editCommand" });
  }
  items.push({ kind: "diagnostic" });
  if (entry.docsUrl) items.push({ kind: "docs", url: entry.docsUrl });
  if (removable) items.push({ kind: "remove" });
  return items;
}
