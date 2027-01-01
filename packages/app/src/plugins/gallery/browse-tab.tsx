import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Image, ScrollView, Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { SettingsCard, SettingsSection } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useContainerWidthBelow } from "@/hooks/use-container-width";
import { ListingInstallControl, useListingActivity } from "./install-control";
import {
  ALL_CATEGORIES,
  categoryLabel,
  featuredListings,
  filterDirectory,
  formatInstallCount,
  listingAuthor,
  listingAuthorAvatar,
  listingFirstImage,
  listingText,
  type DirectorySort,
} from "./listing";
import type { PluginDirectory } from "./directory";
import { HostsUnavailable } from "./host-states";
import { describeHostFailures, type PluginHost } from "./plugin-hosts";
import { PluginMeta, PluginRow, PluginTile } from "./plugin-row";
import type { MergedPluginDirectory } from "./queries";
import { PluginRowsSkeleton } from "./skeletons";
import type { PluginGallery } from "./use-plugin-gallery";

const SORTS: DirectorySort[] = ["popular", "recent", "name"];
// Below this width the featured grid has two columns instead of four.
const FEATURED_FOUR_COLUMNS = 760;
const LISTING_PAGE = 50;

/** "author · 1.1k installs". */
export function useListingMeta() {
  const { t } = useTranslation();
  return useCallback(
    (listing: PluginListing) =>
      listing.installs === undefined
        ? listingAuthor(listing)
        : `${listingAuthor(listing)} · ${t("settings.plugins.gallery.installs", {
            count: listing.installs,
            installs: formatInstallCount(listing.installs),
          })}`,
    [t],
  );
}

function ListingRow({
  gallery,
  listing,
  onInstall,
  directory,
}: {
  gallery: PluginGallery;
  listing: PluginListing;
  onInstall(listing: PluginListing, hosts?: readonly PluginHost[]): void;
  directory: MergedPluginDirectory;
}) {
  const { i18n } = useTranslation();
  const compact = useIsCompactFormFactor();
  const meta = useListingMeta();
  const { progress, installError } = useListingActivity(gallery, listing);
  const { name, description } = listingText(listing, i18n.language);
  const open = useCallback(() => directory.open(listing.id), [directory, listing.id]);
  const prepare = useCallback(() => directory.prefetch(listing.id), [directory, listing.id]);
  return (
    <PluginRow
      name={name}
      icon={listing.icon}
      description={description}
      meta={meta(listing)}
      authorAvatar={listingAuthorAvatar(listing)}
      error={progress ? undefined : installError}
      // The host pill needs the room on a phone, and every row in the list ends the same way.
      chevron={!compact || gallery.hosts.length === 1}
      onPress={open}
      onPrepareOpen={prepare}
      accessibilityLabel={name}
      testID={`plugin-listing-${listing.id}`}
    >
      <ListingInstallControl gallery={gallery} listing={listing} onInstall={onInstall} />
    </PluginRow>
  );
}

type HoverState = PressableStateCallbackType & { hovered?: boolean };

function FeaturedCard({
  listing,
  directory,
}: {
  listing: PluginListing;
  directory: MergedPluginDirectory;
}) {
  const { i18n } = useTranslation();
  const meta = useListingMeta();
  const { name, description } = listingText(listing, i18n.language);
  const image = listingFirstImage(listing, i18n.language);
  const source = useMemo(() => (image ? { uri: image } : null), [image]);
  const open = useCallback(() => directory.open(listing.id), [directory, listing.id]);
  const prepare = useCallback(() => directory.prefetch(listing.id), [directory, listing.id]);
  const cardStyle = useCallback(
    ({ hovered }: HoverState) => [styles.featured, hovered && styles.featuredHovered],
    [],
  );
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={name}
      onPress={open}
      onHoverIn={prepare}
      onPressIn={prepare}
      style={cardStyle}
      highlightStyle={styles.featuredPressed}
      testID={`plugin-featured-${listing.id}`}
    >
      <View style={styles.media}>
        {source ? <Image source={source} style={styles.mediaImage} resizeMode="cover" /> : null}
      </View>
      <View style={styles.featuredBody}>
        <View style={styles.featuredTitle}>
          <PluginTile name={name} icon={listing.icon} />
          <Text style={styles.featuredName} numberOfLines={1}>
            {name}
          </Text>
        </View>
        <Text style={styles.featuredDescription} numberOfLines={2}>
          {description}
        </Text>
        <PluginMeta text={meta(listing)} authorAvatar={listingAuthorAvatar(listing)} />
      </View>
    </PressHighlight>
  );
}

/** Every featured listing: a row to swipe on a phone, a grid of four or two columns otherwise. */
function Featured({
  listings,
  directory,
}: {
  listings: PluginListing[];
  directory: MergedPluginDirectory;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const grid = useContainerWidthBelow(FEATURED_FOUR_COLUMNS, { initialIsBelow: false });
  const cellStyle = grid.isBelow ? styles.cellHalf : styles.cellQuarter;
  return (
    <SettingsSection title={t("settings.plugins.gallery.sections.featured")}>
      {compact ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.featuredRow}
        >
          {listings.map((listing) => (
            <View key={listing.id} style={styles.cellSwipe}>
              <FeaturedCard listing={listing} directory={directory} />
            </View>
          ))}
        </ScrollView>
      ) : (
        <View style={styles.featuredGrid} onLayout={grid.onLayout}>
          {listings.map((listing) => (
            <View key={listing.id} style={cellStyle}>
              <FeaturedCard listing={listing} directory={directory} />
            </View>
          ))}
        </View>
      )}
    </SettingsSection>
  );
}

function FilterOption<Value extends string>({
  option,
  selected,
  onChange,
}: {
  option: { value: Value; label: string };
  selected: boolean;
  onChange(value: Value): void;
}) {
  const select = useCallback(() => onChange(option.value), [onChange, option.value]);
  return (
    <DropdownMenuItem selected={selected} onSelect={select}>
      {option.label}
    </DropdownMenuItem>
  );
}

function FilterMenu<Value extends string>({
  label,
  value,
  options,
  onChange,
  testID,
}: {
  label: string;
  value: Value;
  options: { value: Value; label: string }[];
  onChange(value: Value): void;
  testID: string;
}) {
  const selected = options.find((option) => option.value === value)?.label ?? value;
  return (
    <DropdownMenu>
      <DropdownTrigger
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${selected}`}
        testID={testID}
      >
        {selected}
      </DropdownTrigger>
      <DropdownMenuContent side="bottom" align="start" width={220} sheetTitle={label}>
        {options.map((option) => (
          <FilterOption
            key={option.value}
            option={option}
            selected={option.value === value}
            onChange={onChange}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The listings in pages: the directory has hundreds, and rendering them all makes switching to
 * Browse and typing in search lag. A new query, category or sort starts again at the first page.
 */
function ListingList({
  gallery,
  listings,
  onInstall,
  directory,
}: {
  gallery: PluginGallery;
  listings: PluginListing[];
  onInstall(listing: PluginListing, hosts?: readonly PluginHost[]): void;
  directory: MergedPluginDirectory;
}) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(LISTING_PAGE);
  const showMore = useCallback(() => setLimit((value) => value + LISTING_PAGE), []);
  if (!listings.length)
    return (
      <SettingsCard testID="plugin-directory-list">
        <View style={styles.empty}>
          <Text style={styles.emptyText}>{t("settings.plugins.gallery.empty.noMatches")}</Text>
        </View>
      </SettingsCard>
    );
  return (
    <>
      <SettingsCard testID="plugin-directory-list">
        {listings.slice(0, limit).map((listing) => (
          <ListingRow
            key={listing.id}
            gallery={gallery}
            listing={listing}
            onInstall={onInstall}
            directory={directory}
          />
        ))}
      </SettingsCard>
      {listings.length > limit ? (
        <View style={styles.more}>
          <Button variant="outline" onPress={showMore} testID="plugin-directory-more">
            {t("settings.plugins.gallery.actions.showMore")}
          </Button>
        </View>
      ) : null}
    </>
  );
}

function Directory({
  gallery,
  index,
  query,
  onInstall,
  directory,
}: {
  gallery: PluginGallery;
  index: PluginDirectory;
  query: string;
  onInstall(listing: PluginListing, hosts?: readonly PluginHost[]): void;
  directory: MergedPluginDirectory;
}) {
  const { t, i18n } = useTranslation();
  const [category, setCategory] = useState<string>(ALL_CATEGORIES);
  const [sort, setSort] = useState<DirectorySort>("popular");
  const listings = filterDirectory(index, { query, category, sort }, i18n.language);
  const browsing = !query.trim() && category === ALL_CATEGORIES;
  const featured = browsing ? featuredListings(index) : [];
  const categoryOptions = useMemo(
    () => [
      { value: ALL_CATEGORIES, label: t("settings.plugins.gallery.filters.allCategories") },
      ...index.categories.map((entry) => ({ value: entry.slug, label: entry.label })),
    ],
    [index.categories, t],
  );
  const sortOptions = useMemo(
    (): { value: DirectorySort; label: string }[] =>
      SORTS.map((value) => ({ value, label: t(`settings.plugins.gallery.filters.${value}`) })),
    [t],
  );
  const listTitle =
    category === ALL_CATEGORIES
      ? t("settings.plugins.gallery.sections.all")
      : categoryLabel(index, category);
  return (
    <>
      <View style={styles.filters}>
        <FilterMenu
          label={t("settings.plugins.gallery.filters.category")}
          value={category}
          options={categoryOptions}
          onChange={setCategory}
          testID="plugin-category-filter"
        />
        <FilterMenu<DirectorySort>
          label={t("settings.plugins.gallery.filters.sort")}
          value={sort}
          options={sortOptions}
          onChange={setSort}
          testID="plugin-sort"
        />
      </View>
      {featured.length ? <Featured listings={featured} directory={directory} /> : null}
      <SettingsSection title={listTitle}>
        <ListingList
          key={`${query}\n${category}\n${sort}`}
          gallery={gallery}
          listings={listings}
          onInstall={onInstall}
          directory={directory}
        />
      </SettingsSection>
    </>
  );
}

/** The hosts whose directory could not be read. What the others list still shows below. */
function DirectoryFailures({
  hosts,
  directory,
}: {
  hosts: readonly PluginHost[];
  directory: MergedPluginDirectory;
}) {
  const { t } = useTranslation();
  if (directory.failures.length === 0) return null;
  return (
    <View style={styles.failures}>
      <Alert
        size="sm"
        variant="error"
        title={t("settings.plugins.gallery.directory.errorTitle")}
        description={describeHostFailures(directory.failures, hosts)}
      >
        <Button variant="outline" onPress={directory.retry}>
          {t("settings.plugins.states.retry")}
        </Button>
      </Alert>
    </View>
  );
}

export function BrowseTab({
  gallery,
  directory,
  query,
  onInstall,
}: {
  gallery: PluginGallery;
  directory: MergedPluginDirectory;
  query: string;
  onInstall(listing: PluginListing, hosts?: readonly PluginHost[]): void;
}) {
  const { t } = useTranslation();
  const { availability } = directory;
  if (availability.kind === "requiresUpdateForReadAccess") {
    return (
      <Alert
        size="sm"
        variant="warning"
        title={t("settings.plugins.gallery.directory.updateForReadAccess")}
      />
    );
  }
  if (availability.kind === "unsupported") {
    return (
      <Alert size="sm" variant="warning" title={t("settings.plugins.gallery.directory.update")} />
    );
  }
  if (availability.kind === "loading") {
    return <PluginRowsSkeleton testID="plugin-directory-loading" />;
  }
  if (availability.kind === "failed") {
    // With multiple hosts, HostAlerts already renders HostFailedAlert above the tab.
    if (gallery.hosts.length > 1) return null;
    return <HostsUnavailable hosts={availability.hosts} />;
  }
  if (availability.kind === "offline") {
    return <HostsUnavailable hosts={gallery.hosts} />;
  }
  let content = directory.pending ? <PluginRowsSkeleton testID="plugin-directory-loading" /> : null;
  if (directory.index)
    content = (
      <Directory
        gallery={gallery}
        index={directory.index}
        query={query}
        onInstall={onInstall}
        directory={directory}
      />
    );
  return (
    <>
      <DirectoryFailures hosts={gallery.hosts} directory={directory} />
      {content}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  failures: { marginBottom: theme.spacing[6] },
  filters: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[6],
  },
  featuredRow: { flexDirection: "row", gap: theme.spacing[3] },
  // Percent widths and a gap would overflow the row, so each cell carries half the gap on each side
  // and the grid pulls out by the same amount to keep the cards on the section's edges.
  featuredGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    marginHorizontal: -theme.spacing[3] / 2,
    marginBottom: -theme.spacing[3],
  },
  cellQuarter: {
    width: "25%",
    paddingHorizontal: theme.spacing[3] / 2,
    marginBottom: theme.spacing[3],
  },
  cellHalf: {
    width: "50%",
    paddingHorizontal: theme.spacing[3] / 2,
    marginBottom: theme.spacing[3],
  },
  cellSwipe: { width: 260 },
  featured: {
    flexGrow: 1,
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  featuredHovered: { backgroundColor: theme.colors.surface2 },
  featuredPressed: { backgroundColor: theme.colors.surface3 },
  media: {
    aspectRatio: 16 / 10,
    backgroundColor: theme.colors.surface2,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  mediaImage: { width: "100%", height: "100%" },
  featuredBody: { padding: theme.spacing[3], gap: theme.spacing[1] },
  featuredTitle: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  featuredName: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
  featuredDescription: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  empty: { padding: theme.spacing[6], alignItems: "center" },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  more: { alignItems: "center", marginTop: theme.spacing[3] },
}));
