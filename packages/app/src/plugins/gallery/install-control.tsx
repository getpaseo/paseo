import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { Button } from "@/components/ui/button";
import { usePluginActivity } from "./host-copy";
import { PluginHostMenu } from "./host-menu";
import { listingText } from "./listing";
import type { PluginHost } from "./plugin-hosts";
import type { PluginGallery } from "./use-plugin-gallery";

/** What is happening to a listing on the shown hosts. */
export function useListingActivity(gallery: PluginGallery, listing: PluginListing | undefined) {
  const entry = listing && gallery.byListing.get(listing.id);
  return usePluginActivity(gallery, { listingId: listing?.id, pluginId: entry?.id }, entry);
}

/**
 * A listing's install state where the user is looking: Install, its progress while it runs, Retry
 * after a failure (the row or page shows why), and once it is installed Uninstall for one host or
 * the host menu for all of them. Everything but the menu's switches asks before it acts.
 */
export function ListingInstallControl({
  gallery,
  listing,
  onInstall,
  primary = false,
}: {
  gallery: PluginGallery;
  listing: PluginListing;
  /** Without hosts, the confirmation picks them. */
  onInstall(listing: PluginListing, hosts?: readonly PluginHost[]): void;
  /** The page's one accent action, on the plugin's own page. */
  primary?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { commands, scope } = gallery;
  const { progress, installError } = useListingActivity(gallery, listing);
  const entry = gallery.byListing.get(listing.id);
  const copies = entry?.copies.filter(
    (copy) => scope.kind === "all" || copy.host.serverId === scope.host.serverId,
  );
  const install = useCallback(() => onInstall(listing), [listing, onInstall]);
  const installOn = useCallback(
    (hosts: readonly PluginHost[]) => onInstall(listing, hosts),
    [listing, onInstall],
  );
  const uninstall = useCallback(() => {
    if (copies) void commands.remove(copies);
  }, [commands, copies]);

  if (entry && scope.kind === "all")
    return (
      <PluginHostMenu
        gallery={gallery}
        entry={entry}
        name={listingText(listing, i18n.language).name}
        onInstall={installOn}
      />
    );
  if (copies?.length) {
    const label = progress ?? t("settings.plugins.actions.remove");
    return (
      <Button
        variant="outline"
        onPress={uninstall}
        loading={progress !== undefined}
        accessibilityLabel={`${label} ${listing.name}`}
        testID={`plugin-uninstall-${listing.id}`}
      >
        {label}
      </Button>
    );
  }
  let label = t("settings.plugins.gallery.actions.install");
  if (progress) label = progress;
  else if (installError) label = t("settings.plugins.gallery.actions.retry");
  return (
    <Button
      variant={primary ? "default" : "outline"}
      onPress={install}
      loading={progress !== undefined}
      accessibilityLabel={`${label} ${listing.name}`}
      testID={`plugin-install-${listing.id}`}
    >
      {label}
    </Button>
  );
}
