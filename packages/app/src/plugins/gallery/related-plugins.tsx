import { router } from "expo-router";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  pluginKnownReviewStatus,
  pluginReviewTone,
  type PluginListing,
  type PluginMeterTone,
} from "@getpaseo/protocol/plugin-registry";
import { SettingsSection } from "@/components/settings";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { formatInstallCount, listingAuthor, listingText } from "./listing";
import { PluginTile } from "./plugin-row";
import type { useMergedPluginDirectory } from "./queries";
import { buildPluginListingRoute } from "./routes";

type MergedDirectory = ReturnType<typeof useMergedPluginDirectory>;

function toneDotStyle(tone: PluginMeterTone) {
  if (tone === "warning") return styles.dotWarning;
  if (tone === "danger") return styles.dotDanger;
  return styles.dotSuccess;
}

function RelatedPluginCard({
  listing,
  wide,
  directory,
}: {
  listing: PluginListing;
  wide: boolean;
  directory: MergedDirectory;
}) {
  const { t, i18n } = useTranslation();
  const text = listingText(listing, i18n.language);
  const author = listingAuthor(listing);
  const reviewStatus = listing.scorecardSummary?.review?.status;
  const knownStatus = reviewStatus ? pluginKnownReviewStatus(reviewStatus) : undefined;
  const open = useCallback(
    () =>
      router.push(buildPluginListingRoute(listing.id, directory.readerOf(listing.id)?.serverId)),
    [directory, listing.id],
  );
  const prepare = useCallback(() => directory.prefetch(listing.id), [directory, listing.id]);

  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={text.name}
      onPress={open}
      onHoverIn={prepare}
      onPressIn={prepare}
      style={[styles.card, wide && styles.cardWide]}
      highlightStyle={styles.pressed}
      testID={`plugin-related-${listing.id}`}
    >
      <View style={styles.top}>
        <PluginTile name={text.name} icon={listing.icon} />
        <View style={styles.identity}>
          <Text style={styles.name} numberOfLines={1}>
            {text.name}
          </Text>
          <Text style={styles.author} numberOfLines={1}>
            @{author}
          </Text>
        </View>
      </View>
      <Text style={styles.description} numberOfLines={2}>
        {text.description}
      </Text>
      <View style={styles.footer}>
        {reviewStatus ? (
          <View style={styles.status}>
            <View style={[styles.dot, toneDotStyle(pluginReviewTone(reviewStatus))]} />
            <Text style={styles.statusText}>
              {knownStatus
                ? t(`settings.plugins.gallery.page.scorecard.reviewStatuses.${knownStatus}`)
                : reviewStatus}
            </Text>
          </View>
        ) : (
          <View />
        )}
        {listing.installs !== undefined ? (
          <Text style={styles.installs}>
            {t("settings.plugins.gallery.installs", {
              count: listing.installs,
              installs: formatInstallCount(listing.installs),
            })}
          </Text>
        ) : null}
      </View>
    </PressHighlight>
  );
}

export function RelatedPluginsSection({
  plugins,
  directory,
}: {
  plugins: readonly PluginListing[];
  /** Where the page got them, which their own pages read them from too. */
  directory: MergedDirectory;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  if (plugins.length === 0) return null;

  return (
    <View style={styles.wrap}>
      <SettingsSection title={t("settings.plugins.gallery.page.related.title")}>
        <View style={[styles.grid, !compact && styles.gridWide]}>
          {plugins.map((listing) => (
            <RelatedPluginCard
              key={listing.id}
              listing={listing}
              wide={!compact}
              directory={directory}
            />
          ))}
        </View>
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  wrap: { marginTop: theme.spacing[8] },
  grid: { gap: theme.spacing[3] },
  gridWide: { flexDirection: "row", flexWrap: "wrap" },
  card: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[3.5],
    gap: theme.spacing[2],
  },
  cardWide: { width: "48.5%", flexGrow: 1, minWidth: 220 },
  pressed: { backgroundColor: theme.colors.surface2 },
  top: { flexDirection: "row", alignItems: "center", gap: theme.spacing[3] },
  identity: { flex: 1, minWidth: 0 },
  name: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  author: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: theme.spacing[1],
  },
  status: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1.5] },
  dot: { width: 6, height: 6, borderRadius: theme.borderRadius.full },
  dotSuccess: { backgroundColor: theme.colors.statusSuccess },
  dotWarning: { backgroundColor: theme.colors.statusWarning },
  dotDanger: { backgroundColor: theme.colors.statusDanger },
  statusText: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  installs: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
}));
