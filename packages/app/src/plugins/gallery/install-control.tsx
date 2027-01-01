import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { Button } from "@/components/ui/button";
import { usePluginActivity } from "./host-copy";
import { PluginHostMenu } from "./host-menu";
import { listingText } from "./listing";
import { installHostState, type PluginHost } from "./plugin-hosts";
import type { PluginGallery } from "./use-plugin-gallery";

/** What is happening to a listing across the hosts. */
export function useListingActivity(gallery: PluginGallery, listing: PluginListing | undefined) {
  const entry = listing && gallery.byListing.get(listing.id);
  return usePluginActivity(gallery, { listingId: listing?.id, pluginId: entry?.id }, entry);
}

/**
 * A listing's install state where the user is looking: Install, its progress while it runs, Retry
 * after a failure (the row or page shows why), and once it is installed Uninstall with one
 * configured host or the host menu with several.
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
  const { commands, hosts } = gallery;
  const { progress, installError } = useListingActivity(gallery, listing);
  const entry = gallery.byListing.get(listing.id);
  const installable = { listingId: listing.id, source: listing.id };
  const canInstallAnywhere = hosts.some(
    (host) => installHostState(host, installable, entry) === "available",
  );
  const install = useCallback(() => onInstall(listing), [listing, onInstall]);
  const installOn = useCallback(
    (targets: readonly PluginHost[]) => onInstall(listing, targets),
    [listing, onInstall],
  );
  const uninstall = useCallback(() => {
    if (entry) void commands.remove(entry.copies);
  }, [commands, entry]);

  if (entry && hosts.length > 1)
    return (
      <PluginHostMenu
        gallery={gallery}
        entry={entry}
        name={listingText(listing, i18n.language).name}
        onInstall={installOn}
      />
    );
  if (entry) {
    const firstCopy = entry.copies[0];
    if (!firstCopy?.host.canManage) return null;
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
  if (!canInstallAnywhere) return null;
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
