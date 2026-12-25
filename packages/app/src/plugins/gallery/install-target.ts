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
  /** The host whose directory showed the listing. */
  readerId?: string;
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

/** A listing as the directory of the host `serverId` has it, once that host is known. */
export function listingInstallChoice(
  {
    serverId,
    listing,
    detail,
  }: { serverId: string | undefined; listing: PluginListing; detail?: PluginListingDetail },
  language: string,
): InstallChoice {
  return {
    listingId: listing.id,
    readerId: serverId,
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
  directory: { serverId: string | undefined; listing: PluginListing | undefined },
  language: string,
): InstallChoice | undefined {
  const { serverId, listing } = directory;
  if (listing) return listingInstallChoice({ serverId, listing }, language);
  const { plugin, source, listingId } = entry;
  if (!source) return undefined;
  return {
    listingId,
    readerId: listingId ? serverId : undefined,
    source,
    subject: listingId ?? entry.id,
    name: pluginDisplayName(plugin),
    sourceLabel: source,
    reviewNotes: 0,
  };
}

/** What a host's own directory has for a listing, read for this confirmation. */
export interface ListingAnswer {
  serverId: string;
  listingId: string;
  pending: boolean;
  listing?: PluginListingDetail;
}

/** Whether a host would install the listing being confirmed: `differs` is another one by that ID. */
export type ListingMatch = "checking" | "same" | "differs" | "missing";

export interface ConfirmedChoice {
  /** The plugin with the facts to confirm. */
  choice: InstallChoice;
  /** By server ID. Empty for a source, which is the same code on every host. */
  matches: ReadonlyMap<string, ListingMatch>;
}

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

/** The listing the user picked, as its host has it now. Without one there, the first host's. */
function listingToConfirm(answers: readonly ListingAnswer[], readerId: string | undefined) {
  const picked = answers.find((answer) => answer.serverId === readerId);
  if (picked?.pending || picked?.listing) return picked;
  if (answers.some((answer) => answer.pending)) return undefined;
  return answers.find((answer) => answer.listing);
}

/**
 * A host installs a listing from its own directory, as that directory is then. Two directories can
 * have different plugins under one ID, and one can change after it was browsed. So the facts to
 * confirm come from the answers, and only hosts that would install exactly that match.
 */
export function confirmChoice(
  choice: InstallChoice,
  allAnswers: readonly ListingAnswer[],
  language: string,
): ConfirmedChoice {
  const answers = allAnswers.filter((answer) => answer.listingId === choice.listingId);
  const confirmed = listingToConfirm(answers, choice.readerId);
  const listing = confirmed?.listing;
  const checking = answers.some((answer) => answer.pending);
  function match(answer: ListingAnswer): ListingMatch {
    if (answer.pending || (!listing && checking)) return "checking";
    if (!answer.listing || !listing) return "missing";
    return installsSameCode(answer.listing, listing) ? "same" : "differs";
  }
  return {
    choice: listing
      ? listingInstallChoice({ serverId: confirmed.serverId, listing, detail: listing }, language)
      : choice,
    matches: new Map(answers.map((answer) => [answer.serverId, match(answer)])),
  };
}
