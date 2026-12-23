import {
  pluginReviewNoteCount,
  type PluginListing,
  type PluginListingDetail,
} from "@getpaseo/protocol/plugin-registry";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { listingAuthor, listingSource, listingText, listingVersion } from "./listing";
import type { PluginInstall } from "./operations";
import type { InstallablePlugin, PluginAcrossHosts } from "./plugin-hosts";

/** One plugin to install, with what its confirmation says about it. */
export interface InstallChoice extends PluginInstall, InstallablePlugin {
  source: string;
  /** The listing the facts below come from, and the host whose directory has it. */
  listing?: { serverId: string; value: PluginListing };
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

/** A listing as the directory of the host `serverId` has it. */
export function listingInstallChoice(
  {
    serverId,
    listing,
    detail,
  }: { serverId: string; listing: PluginListing; detail?: PluginListingDetail },
  language: string,
): InstallChoice {
  return {
    listingId: listing.id,
    listing: { serverId, value: listing },
    source: listing.id,
    subject: listing.id,
    name: listingText(listing, language).name,
    author: listingAuthor(listing),
    sourceLabel: listingSource(listing),
    version: listingVersion(listing),
    reviewNotes: pluginReviewNoteCount(listing, detail),
  };
}

/**
 * Another host's plugin, installed from the same place. Undefined for a local folder. No version:
 * the host installs the newest one, which can be newer than the copy it is offered from.
 */
export function installedPluginChoice(
  entry: PluginAcrossHosts,
  directory: { serverId: string; listing: PluginListing | undefined },
  language: string,
): InstallChoice | undefined {
  const { serverId, listing } = directory;
  if (listing) return listingInstallChoice({ serverId, listing }, language);
  const { plugin, source, listingId } = entry;
  if (!source) return undefined;
  return {
    listingId,
    source,
    subject: listingId ?? entry.id,
    name: pluginDisplayName(plugin),
    sourceLabel: source,
    reviewNotes: 0,
  };
}

/** What a host's own directory answered for a listing. */
export interface ListingAnswer {
  serverId: string;
  pending: boolean;
  listing?: PluginListing;
}

/** Whether a host would install the listing being confirmed: `differs` is another one by that ID. */
export type ListingMatch = "checking" | "same" | "differs" | "missing";

function installsSameCode(left: PluginListing, right: PluginListing): boolean {
  return (
    left.author.github === right.author.github &&
    left.repository.url === right.repository.url &&
    left.artifact.kind === right.artifact.kind &&
    left.artifact.package === right.artifact.package &&
    left.artifact.version === right.artifact.version &&
    left.artifact.commit === right.artifact.commit
  );
}

/**
 * A host installs a listing from its own directory, and two directories can have different plugins
 * under one ID. This picks the listing to confirm and says which hosts would install exactly that.
 * Without one from the start, it is the first host's.
 */
export function matchListing(
  confirmed: InstallChoice["listing"],
  answers: readonly ListingAnswer[],
): { listing: InstallChoice["listing"]; matches: ReadonlyMap<string, ListingMatch> } {
  const settled = answers.every((answer) => !answer.pending);
  const first = settled ? answers.find((answer) => answer.listing) : undefined;
  const listing =
    confirmed ?? (first?.listing && { serverId: first.serverId, value: first.listing });
  function match(answer: ListingAnswer): ListingMatch {
    if (answer.serverId === listing?.serverId) return "same";
    if (answer.pending || (!listing && !settled)) return "checking";
    if (!answer.listing || !listing) return "missing";
    return installsSameCode(answer.listing, listing.value) ? "same" : "differs";
  }
  return { listing, matches: new Map(answers.map((item) => [item.serverId, match(item)])) };
}
