import { Heart } from "lucide-react-native";
import type { TFunction } from "i18next";
import { useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import {
  pluginFundingLinks,
  pluginSafeHttpsUrl,
  type PluginListing,
  type PluginListingDetail,
} from "@getpaseo/protocol/plugin-registry";
import { formatPluginInstallation } from "@getpaseo/protocol/plugin-source-reference";
import { SettingsCard } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { openExternalUrl } from "@/utils/open-external-url";
import {
  formatPluginDate,
  listingAuthor,
  listingAuthorAvatar,
  listingSource,
  listingVersion,
} from "./listing";
import { AuthorAvatar } from "./plugin-row";

const ThemedHeart = withUnistyles(Heart);
const sponsorHeartIcon = <ThemedHeart size={14} uniProps={mutedIconColorMapping} />;

function DetailValue({ children, mono = false }: { children: ReactNode; mono?: boolean }) {
  return (
    <Text style={[styles.detailValue, mono && styles.detailValueMono]} numberOfLines={1}>
      {children}
    </Text>
  );
}

function detailSource(plugin: PluginListItem | undefined, listing: PluginListing | undefined) {
  if (plugin?.installation) return formatPluginInstallation(plugin.installation);
  if (plugin) return plugin.path;
  if (!listing) return undefined;
  return listingSource(listing);
}

function formatPlatforms(
  platforms: readonly string[] | undefined,
  t: TFunction,
): string | undefined {
  if (!platforms || platforms.length === 0) return undefined;
  const normalized = new Set(platforms.map((entry) => entry.toLowerCase()));
  const hasBothMobile = normalized.has("ios") && normalized.has("android");
  const labels: string[] = [];
  let mobileAdded = false;
  for (const raw of platforms) {
    const key = raw.toLowerCase();
    if (key === "desktop") {
      labels.push(t("settings.plugins.gallery.details.platformNames.desktop"));
    } else if (key === "web") {
      labels.push(t("settings.plugins.gallery.details.platformNames.web"));
    } else if ((key === "ios" || key === "android") && hasBothMobile) {
      if (!mobileAdded) {
        labels.push(t("settings.plugins.gallery.details.platformNames.mobile"));
        mobileAdded = true;
      }
    } else if (key === "ios") {
      labels.push(t("settings.plugins.gallery.details.platformNames.ios"));
    } else if (key === "android") {
      labels.push(t("settings.plugins.gallery.details.platformNames.android"));
    } else {
      labels.push(raw);
    }
  }
  return labels.length > 0 ? labels.join(" · ") : undefined;
}

export function DetailsCard({
  plugin,
  listing,
  detail,
  categories,
}: {
  plugin?: PluginListItem;
  listing?: PluginListing;
  detail?: PluginListingDetail;
  categories?: readonly string[];
}) {
  const { t } = useTranslation();
  const version = plugin?.installation?.currentRevision ?? (listing && listingVersion(listing));
  const source = listing ? undefined : detailSource(plugin, listing);
  const compatibility = listing?.requirements?.paseo;
  const platforms = formatPlatforms(detail?.review?.platforms, t);
  const rows: Array<{ key: string; label: string; value: string; mono?: boolean }> = [];
  if (version)
    rows.push({
      key: "version",
      label: t("settings.plugins.gallery.install.version"),
      value: version,
      mono: true,
    });
  if (compatibility)
    rows.push({
      key: "compat",
      label: t("settings.plugins.gallery.details.compatibility"),
      value: `Paseo ${compatibility}`,
      mono: true,
    });
  if (platforms)
    rows.push({
      key: "platforms",
      label: t("settings.plugins.gallery.details.platforms"),
      value: platforms,
    });
  if (listing?.license)
    rows.push({
      key: "license",
      label: t("settings.plugins.gallery.details.license"),
      value: listing.license,
    });
  if (listing) {
    rows.push({
      key: "published",
      label: t("settings.plugins.gallery.details.published"),
      value: formatPluginDate(listing.publishedAt),
    });
    rows.push({
      key: "updated",
      label: t("settings.plugins.gallery.details.updated"),
      value: formatPluginDate(listing.updatedAt),
    });
  }
  if (source)
    rows.push({
      key: "source",
      label: t("settings.plugins.gallery.install.source"),
      value: source,
    });

  return (
    <SettingsCard>
      <View style={styles.kvCard}>
        {rows.map((row) => (
          <View key={row.key} style={styles.kvRow}>
            <Text style={styles.kvLabel}>{row.label}</Text>
            <DetailValue mono={row.mono}>{row.value}</DetailValue>
          </View>
        ))}
      </View>
      {categories && categories.length > 0 ? (
        <View style={styles.categoryWrap}>
          {categories.map((label) => (
            <View key={label} style={styles.categoryPill}>
              <Text style={styles.categoryText}>{label}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </SettingsCard>
  );
}

function SponsorButton({ label, url }: { label: string; url: string }) {
  const open = useCallback(() => {
    void openExternalUrl(url);
  }, [url]);
  return (
    <Button variant="outline" onPress={open} leftIcon={sponsorHeartIcon}>
      {label}
    </Button>
  );
}

export function AuthorCard({
  listing,
  authorPluginCount,
}: {
  listing: PluginListing;
  authorPluginCount: number;
}) {
  const { t } = useTranslation();
  const authorName = listingAuthor(listing);
  const avatar = listingAuthorAvatar(listing);
  const githubUrl = `https://github.com/${encodeURIComponent(listing.author.github)}`;
  const npmUrl = listing.author.npm
    ? `https://www.npmjs.com/~${encodeURIComponent(listing.author.npm)}`
    : undefined;
  const websiteUrl = pluginSafeHttpsUrl(listing.author.website);
  const fundingLinks = pluginFundingLinks(listing);

  return (
    <SettingsCard>
      <View style={styles.authorCard}>
        <View style={styles.authorHead}>
          <AuthorAvatar url={avatar} />
          <View style={styles.authorIdentity}>
            <Text style={styles.authorName} numberOfLines={1}>
              {authorName}
            </Text>
            <Text style={styles.authorHandle} numberOfLines={1}>
              @{listing.author.github}
              {authorPluginCount > 1
                ? ` · ${t("settings.plugins.gallery.details.morePlugins", { count: authorPluginCount })}`
                : ""}
            </Text>
          </View>
        </View>
        {listing.author.bio ? <Text style={styles.authorBio}>{listing.author.bio}</Text> : null}
        <View style={styles.authorLinks}>
          <ExternalLink href={githubUrl} label="GitHub" />
          {npmUrl ? <ExternalLink href={npmUrl} label="npm" /> : null}
          {websiteUrl ? (
            <ExternalLink
              href={websiteUrl}
              label={websiteUrl.replace(/^https:\/\/(?:www\.)?/, "").replace(/\/$/, "")}
            />
          ) : null}
        </View>
        {fundingLinks.length > 0 ? (
          <View style={styles.fundingStack}>
            {fundingLinks.map((entry) => (
              <SponsorButton
                key={entry.url}
                url={entry.url}
                label={entry.label ?? t("settings.plugins.gallery.actions.sponsor")}
              />
            ))}
          </View>
        ) : null}
      </View>
    </SettingsCard>
  );
}

const styles = StyleSheet.create((theme) => ({
  kvCard: { padding: theme.spacing[4], gap: theme.spacing[3] },
  kvRow: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  kvLabel: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 0,
  },
  detailValue: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    textAlign: "right",
    flexShrink: 1,
  },
  detailValueMono: { fontFamily: theme.fontFamily.mono },
  categoryWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  categoryPill: {
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: 2,
  },
  categoryText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  authorCard: { padding: theme.spacing[4], gap: theme.spacing[3] },
  authorHead: { flexDirection: "row", alignItems: "center", gap: theme.spacing[3] },
  authorIdentity: { flex: 1, minWidth: 0 },
  authorName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  authorHandle: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  authorBio: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 19,
  },
  authorLinks: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[3] },
  fundingStack: { gap: theme.spacing[2] },
}));
