import ChevronRight from "lucide-react-native/icons/chevron-right";
import type { TFunction } from "i18next";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  pluginReleasesUrl,
  pluginRevisionBadge,
  pluginRevisionDestinationKind,
  pluginRevisions,
  pluginSafeHttpsUrl,
  type PluginListing,
  type PluginListingDetail,
  type PluginRevision,
} from "@getpaseo/protocol/plugin-registry";
import { SettingsCard } from "@/components/settings";
import { mapLayout, SWITCH_HEIGHT } from "@/components/ui/control-geometry";
import { ExternalLink } from "@/components/ui/external-link";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { openExternalUrl } from "@/utils/open-external-url";
import { formatPluginDate } from "./listing";

const ThemedChevron = withUnistyles(ChevronRight);

function destinationLabel(revision: PluginRevision, t: TFunction): string {
  switch (pluginRevisionDestinationKind(revision)) {
    case "release":
      return t("settings.plugins.gallery.page.updates.githubRelease");
    case "commit":
      return t("settings.plugins.gallery.page.updates.commitSnapshot");
    case "npm":
      return t("settings.plugins.gallery.page.updates.npmPackage");
    default:
      return t("settings.plugins.gallery.actions.repository");
  }
}

function reviewPrSuffix(url: string): string {
  const match = /\/pull\/(\d+)/.exec(url);
  return match ? ` #${match[1]}` : "";
}

function RevisionRow({ revision, current }: { revision: PluginRevision; current: boolean }) {
  const { t } = useTranslation();
  const href = pluginSafeHttpsUrl(revision.url);
  const reviewHref = pluginSafeHttpsUrl(revision.reviewUrl);
  const open = useCallback(() => {
    if (href) void openExternalUrl(href);
  }, [href]);

  const kindText = pluginRevisionBadge(revision);
  const dest = destinationLabel(revision, t);

  const metaLine = (
    <View style={styles.metaRow}>
      <Text style={styles.date}>{formatPluginDate(revision.publishedAt)}</Text>
      {reviewHref ? (
        <ExternalLink
          href={reviewHref}
          label={`${t("settings.plugins.gallery.page.scorecard.reviewPr")}${reviewPrSuffix(reviewHref)}`}
        />
      ) : null}
    </View>
  );

  const content = (
    <>
      <View style={styles.left}>
        <View style={styles.topLine}>
          <Text style={styles.label}>{revision.label}</Text>
          <View style={styles.kindBadge}>
            <Text style={styles.kindText}>{kindText}</Text>
          </View>
          {current ? (
            <View style={styles.currentBadge}>
              <Text style={styles.currentText}>
                {t("settings.plugins.gallery.page.updates.currentPin")}
              </Text>
            </View>
          ) : null}
        </View>
        {metaLine}
      </View>
      {href ? (
        <View style={styles.right}>
          <Text style={styles.dest}>{dest}</Text>
          <ThemedChevron size={14} uniProps={mutedIconColorMapping} />
        </View>
      ) : null}
    </>
  );

  if (href) {
    return (
      <PressHighlight
        accessibilityRole="link"
        onPress={open}
        style={styles.row}
        highlightStyle={styles.pressed}
      >
        {content}
      </PressHighlight>
    );
  }
  return <View style={styles.row}>{content}</View>;
}

export function PluginUpdatesTab({
  listing,
  detail,
}: {
  listing: PluginListing;
  detail?: PluginListingDetail;
}) {
  const { t } = useTranslation();
  const revisions = pluginRevisions(detail ?? listing);
  const releases = pluginReleasesUrl(listing.repository.url);
  const footerHref = releases ?? pluginSafeHttpsUrl(listing.repository.url);

  return (
    <View style={styles.container}>
      <SettingsCard>
        {revisions.map((revision, index) => (
          <RevisionRow
            key={`${revision.kind}-${revision.label}-${revision.publishedAt}`}
            revision={revision}
            current={index === 0}
          />
        ))}
        {footerHref ? (
          <View style={styles.footer}>
            <ExternalLink
              href={footerHref}
              label={
                releases
                  ? t("settings.plugins.gallery.page.updates.viewAllReleases")
                  : t("settings.plugins.gallery.page.updates.viewRepository")
              }
            />
          </View>
        ) : null}
      </SettingsCard>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { gap: theme.spacing[4] },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
    minHeight: mapLayout(SWITCH_HEIGHT, (height) => height + theme.spacing[4] * 2),
    gap: theme.spacing[3],
  },
  pressed: { backgroundColor: theme.colors.surface2 },
  left: { flex: 1, minWidth: 0, gap: theme.spacing[1] },
  topLine: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[2] },
  metaRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[3] },
  label: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  date: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  kindBadge: {
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 1,
  },
  kindText: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
  currentBadge: {
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 1,
  },
  currentText: {
    color: theme.colors.statusSuccess,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  right: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  dest: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  footer: { paddingHorizontal: theme.spacing[4], paddingVertical: theme.spacing[3] },
}));
