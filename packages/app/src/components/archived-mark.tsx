import Archive from "lucide-react-native/icons/archive";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { StatusBadge } from "@/components/ui/status-badge";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";

/**
 * How something archived is marked, wherever it appears: a result in a list carries
 * `ArchivedBadge`, and a screen about one archived workspace leads with `ArchivedGlyph`. A
 * sidebar row sits under the Archived header, so it carries no mark and only recedes at rest.
 */

const ThemedArchive = withUnistyles(Archive);
const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const badgeIconMapping = (theme: Theme) => ({
  size: theme.fontSize.sm,
  color: theme.colors.foregroundMuted,
});

const BADGE_ICON = <ThemedArchive uniProps={badgeIconMapping} />;

export function ArchivedBadge() {
  const { t } = useTranslation();
  return <StatusBadge label={t("agentList.badges.archived")} leading={BADGE_ICON} />;
}

export function ArchivedGlyph({ size, strokeWidth }: { size: number; strokeWidth?: number }) {
  return <ThemedArchive size={size} strokeWidth={strokeWidth} uniProps={mutedMapping} />;
}

/** Hover and selection bring an archived row forward, so the open one still reads as selected. */
export function archivedRowRecedes(backdrop: SidebarSurfaceBackdrop): boolean {
  return backdrop === "surfaceSidebar" || backdrop === "surface0";
}

export const archivedMarkStyles = StyleSheet.create({
  receded: { opacity: 0.55 },
});
