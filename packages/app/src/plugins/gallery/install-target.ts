import {
  pluginReviewNoteCount,
  type PluginListing,
  type PluginListingDetail,
} from "@getpaseo/protocol/plugin-registry";
import { pluginDisplayName } from "@/plugins/plugin-list";
import {
  installedVersion,
  listingAuthor,
  listingSource,
  listingText,
  listingVersion,
} from "./listing";
import type { PluginInstall } from "./operations";
import type { InstallablePlugin, PluginAcrossHosts } from "./plugin-hosts";

/** One plugin to install, with what its confirmation says about it. */
export interface InstallChoice extends PluginInstall, InstallablePlugin {
  source: string;
  name: string;
  author?: string;
  sourceLabel: string;
  version?: string;
  reviewNotes: number;
}

/** What the sheet installs: known plugins, or a source the user types. */
export type InstallTarget =
  | { kind: "source" }
  | {
      kind: "plugins";
      plugins: readonly InstallChoice[];
      /** The hosts already picked. Without them, the shown hosts that lack the plugin. */
      serverIds?: readonly string[];
    };

export function listingInstallChoice(
  listing: PluginListing,
  detail: PluginListingDetail | undefined,
  language: string,
): InstallChoice {
  return {
    listingId: listing.id,
    source: listing.id,
    subject: listing.id,
    name: listingText(listing, language).name,
    author: listingAuthor(listing),
    sourceLabel: listingSource(listing),
    version: listingVersion(listing),
    reviewNotes: pluginReviewNoteCount(listing, detail),
  };
}

/** Another host's plugin, installed from the same place. Undefined for a local folder. */
export function installedPluginChoice(
  entry: PluginAcrossHosts,
  listing: PluginListing | undefined,
  language: string,
): InstallChoice | undefined {
  if (listing) return listingInstallChoice(listing, undefined, language);
  const { plugin, source, listingId } = entry;
  if (!source) return undefined;
  return {
    listingId,
    source,
    subject: listingId ?? entry.id,
    name: pluginDisplayName(plugin),
    sourceLabel: source,
    version: installedVersion(plugin),
    reviewNotes: 0,
  };
}
