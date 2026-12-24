import { readBaseProviderId } from "./instance";

export type ProviderMenuItem = "checkAgain" | "duplicate" | "diagnostic" | "docs" | "remove";

/** The actions in a provider's menu, in the order they show. */
export function readProviderMenuItems({
  entry,
  configured,
  duplicates,
  removable,
}: {
  entry: { provider: string; extends?: string; docsUrl?: string };
  /** The host's provider config, or null until it has loaded. */
  configured: Record<string, { extends?: string }> | null;
  /** The host can make duplicates. */
  duplicates: boolean;
  /** Config owns the provider, so Remove can delete it. */
  removable: boolean;
}): ProviderMenuItem[] {
  const items: ProviderMenuItem[] = ["checkAgain"];
  if (duplicates && configured && readBaseProviderId(entry, configured) !== null) {
    items.push("duplicate");
  }
  items.push("diagnostic");
  if (entry.docsUrl) items.push("docs");
  if (removable) items.push("remove");
  return items;
}
