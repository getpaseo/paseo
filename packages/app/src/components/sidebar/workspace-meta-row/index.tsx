import { sidebarMetrics } from "@/components/sidebar/sidebar-metrics";

import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type GestureResponderEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ExternalLink from "lucide-react-native/icons/external-link";
import Folder from "lucide-react-native/icons/folder";
import GitBranch from "lucide-react-native/icons/git-branch";
import Globe from "lucide-react-native/icons/globe";
import {
  workspaceLabelKey,
  type WorkspaceLabelDefinition,
} from "@getpaseo/protocol/workspace-labels";
import type { HostBadgeModel } from "@/hosts/appearance";
import { HostBadge, HOST_BADGE_ICON_SIZE } from "@/hosts/host-badge";
import { WorkspaceLabelChip, WORKSPACE_LABEL_CHIP_INSET } from "@/workspace-labels/chip";
import type { PrHint } from "@/git/pr-hint";
import { getForgePresentation, normalizeForge } from "@/git/forge";
import { openExternalUrl } from "@/utils/open-external-url";
import { useSidebarMetaPreferences } from "@/components/sidebar/display-preferences/model";
import type { Theme } from "@/styles/theme";
import { PullRequestStateIcon } from "@/git/pull-request-state-icon";
import {
  PluginWorkspaceRowBadgeItems,
  usePluginWorkspaceRowBadgeItems,
} from "@/plugins/workspace-row-badge-items";
import { DiffStat } from "@/components/diff-stat";
import { CheckIndicator } from "./check-indicator";
import type { CheckSummary, CheckSummaryState } from "./check-summary";

import { selectMetaRowItems, type MetaRowItem } from "./meta-items";
import { workspaceServiceLabelKey, type WorkspaceServiceSummary } from "./service-summary";
import { useClientForgeHost } from "@/git/client-forge-registry";

export { selectWorkspaceMetaFacts, type WorkspaceMetaFacts } from "./workspace-meta-facts";
export type { MetaRowItem } from "./meta-items";
export {
  selectWorkspaceServiceSummary,
  workspaceServiceLabelKey,
  type WorkspaceServiceSummary,
} from "./service-summary";

/**
 * One size for every glyph on the line. The items are peers — host, change request, CI,
 * running service — so a glyph that differs in size reads as a different rank. The host badge
 * owns the size because it is the one item that also appears off this line.
 */
const META_ICON_SIZE = HOST_BADGE_ICON_SIZE;

const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedFolder = withUnistyles(Folder);
const ThemedGitBranch = withUnistyles(GitBranch);
const ThemedGlobe = withUnistyles(Globe);

/** Stable identity so a row without labels doesn't re-select its items on every render. */
const EMPTY_LABELS: readonly WorkspaceLabelDefinition[] = [];

const foregroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const dangerMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });

/**
 * The line of workspace facts under a title: which host it lives on, its change request, that
 * change request's CI, any running service, and the labels someone put on it. Everything the
 * row knows about a workspace that isn't its name.
 *
 * `WorkspaceMetaRow` is the sidebar's line, which draws what the user's display preferences
 * allow. `WorkspaceMetaLine` is the line itself, for a surface that chooses its own items.
 */
export function WorkspaceMetaRow({
  serverId,
  currentBranch,
  projectName,
  hostBadge,
  prHint,
  serviceSummary,
  labels = EMPTY_LABELS,
  workspace = null,
}: {
  serverId?: string;
  currentBranch: string | null;
  projectName: string | null;
  hostBadge: HostBadgeModel | null;
  prHint: PrHint | null;
  serviceSummary: WorkspaceServiceSummary | null;
  labels?: readonly WorkspaceLabelDefinition[];
  /** The real workspace behind the row; previews leave it out and get no plugin items. */
  workspace?: { serverId: string; workspaceId: string } | null;
}) {
  const { rowItems, checksDisplay } = useSidebarMetaPreferences();
  const items = selectMetaRowItems({
    currentBranch,
    projectName,
    hasHostBadge: hostBadge !== null,
    prHint,
    serviceSummary,
    labels,
    visible: rowItems,
    checksDisplay,
  });
  return (
    <WorkspaceMetaLine
      items={items}
      hostBadge={hostBadge}
      serverId={serverId}
      workspace={workspace}
    />
  );
}

/**
 * Draws the items it is handed, in order. Which items a surface shows, and in what order, is
 * that surface's decision; this owns how each one looks and which of them gives way when the
 * line runs out of room.
 *
 * Items are peers set apart by space alone rather than ranked by chrome. The row's one `gap`
 * spaces its own items and plugin items alike. The host used to be a tinted pill on the title
 * line, which made it the loudest thing in a row whose subject is the title; flattening it lets
 * the line read as one piece of secondary text.
 *
 * Labels are the one exception, and a deliberate one. Everything else here reports state, and
 * state has its own colors — a label is a name a person chose, so it carries its own identity
 * color on a tint instead (see `WorkspaceLabelChip`). It sits last so the reported facts are
 * read first, and it stays the same height as the rest of the line.
 *
 * Plugin items follow everything the row knows itself. They are direct children of the line, so
 * one that renders nothing takes no space.
 */
export function WorkspaceMetaLine({
  items,
  hostBadge,
  serverId,
  workspace = null,
}: {
  items: readonly MetaRowItem[];
  hostBadge: HostBadgeModel | null;
  serverId?: string;
  /** The real workspace behind the line; leave it out and the line gets no plugin items. */
  workspace?: { serverId: string; workspaceId: string } | null;
}) {
  const pluginItems = usePluginWorkspaceRowBadgeItems(workspace?.serverId ?? null);

  if (items.length === 0 && (!workspace || pluginItems.length === 0)) return null;

  return (
    <View style={styles.row}>
      {items.map((item, index) => (
        <MetaItemNode
          key={item.kind}
          item={item}
          hostBadge={hostBadge}
          leading={index === 0}
          serverId={serverId ?? workspace?.serverId}
        />
      ))}
      {workspace ? (
        <PluginWorkspaceRowBadgeItems targets={pluginItems} workspaceId={workspace.workspaceId} />
      ) : null}
    </View>
  );
}

function MetaItemNode({
  item,
  hostBadge,
  leading,
  serverId,
}: {
  item: MetaRowItem;
  hostBadge: HostBadgeModel | null;
  /** First on the line, so this item's ink sets the rail the title above it already uses. */
  leading: boolean;
  serverId?: string;
}): ReactNode {
  if (item.kind === "branch") {
    return <IdentityItem kind="branch" name={item.name} />;
  }
  if (item.kind === "project") {
    return <IdentityItem kind="project" name={item.name} />;
  }
  if (item.kind === "host") {
    return hostBadge ? <HostBadge badge={hostBadge} /> : null;
  }
  if (item.kind === "changeRequest") {
    return <PullRequestItem hint={item.hint} serverId={serverId} />;
  }
  if (item.kind === "checks") {
    return <ChecksItem summary={item.summary} label={item.label} />;
  }
  if (item.kind === "diff") {
    return <DiffItem additions={item.additions} deletions={item.deletions} />;
  }
  if (item.kind === "labels") {
    return <LabelsItem labels={item.labels} leading={leading} />;
  }
  return <ServiceItem summary={item.summary} />;
}

function IdentityItem({ kind, name }: { kind: "branch" | "project"; name: string }) {
  const Icon = kind === "branch" ? ThemedGitBranch : ThemedFolder;
  return (
    <View style={styles.identityItem} testID={`sidebar-workspace-${kind}`}>
      <View style={styles.identityIcon}>
        <Icon size={META_ICON_SIZE} uniProps={mutedMapping} />
      </View>
      <Text style={styles.identityText} numberOfLines={1}>
        {name}
      </Text>
    </View>
  );
}

/**
 * `DiffStat` is 20pt tall for the toolbars it was drawn for. Held to the line's own height here so
 * a row with a diff is no taller than the same row without one.
 */
function DiffItem({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <View style={styles.diffItem}>
      <DiffStat additions={additions} deletions={deletions} testID="workspace-meta-diff" />
    </View>
  );
}

/**
 * Every label on the workspace, in one run, spaced like the line's other items.
 *
 * The run shrinks and clips, the way the host badge does. A `+N` counter would be a second
 * thing to read on a line that exists to be skimmed.
 *
 * A workspace whose only meta item is its labels puts a chip where every other row puts a glyph,
 * and a chip's ground is chrome — so it hangs left by its own padding and the label's first
 * letter lands on the rail the title above it uses. Mid-line the ground stays in the flow: it is
 * the chip's visible edge, so it is what the gap is measured to.
 */
function LabelsItem({
  labels,
  leading,
}: {
  labels: readonly WorkspaceLabelDefinition[];
  leading: boolean;
}) {
  return (
    <View style={[styles.labels, leading && styles.labelsLeading]}>
      {labels.map((label) => (
        <WorkspaceLabelChip key={workspaceLabelKey(label.name)} label={label} />
      ))}
    </View>
  );
}

/**
 * The only thing on the line that navigates, so it is the only thing that answers the
 * pointer: it brightens to full foreground and its icon becomes an external-link arrow,
 * saying where the click goes before you spend it.
 *
 * `onHoverIn`/`onHoverOut` with local state is safe here despite the usual rule in
 * docs/hover.md — the state never leaves this Pressable, and nothing pressable is nested
 * inside it, so there is no second hover state machine to fight. Both icons are the same
 * size, so the swap can't move the target out from under the cursor.
 */
function PullRequestItem({ hint, serverId }: { hint: PrHint; serverId?: string }) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const clientForgeHost = useClientForgeHost(serverId ?? "");
  const presentation = getForgePresentation(normalizeForge(hint.forge), clientForgeHost);

  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      void openExternalUrl(hint.url);
    },
    [hint.url],
  );
  const handlePressIn = useCallback((event: GestureResponderEvent) => event.stopPropagation(), []);
  const handleHoverIn = useCallback(() => setIsHovered(true), []);
  const handleHoverOut = useCallback(() => setIsHovered(false), []);

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={t("workspace.git.pr.accessibility.pullRequest", {
        number: hint.number,
        context: presentation.changeRequestContext,
      })}
      hitSlop={4}
      onPressIn={handlePressIn}
      onPress={handlePress}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      style={pressableItemStyle}
    >
      {isHovered ? (
        <ThemedExternalLink size={META_ICON_SIZE} uniProps={foregroundMapping} />
      ) : (
        <PullRequestStateIcon state={hint.state} size={META_ICON_SIZE} />
      )}
      <Text style={isHovered ? styles.prTextHovered : styles.prText} numberOfLines={1}>
        {hint.number}
        {/* An open change request is the unremarkable case and says nothing extra; a merged
            or closed one is why the row still looks like it has work in it. */}
        {hint.state === "open" ? "" : ` ${t(PR_STATE_LABEL_KEYS[hint.state])}`}
      </Text>
    </Pressable>
  );
}

/**
 * By default every state says its own name. A tick on its own has no subject — the reader has to
 * already know the glyph is about CI to read it at all, and sitting after a host and a change
 * request it reads as something left over. One short word costs less than that ambiguity, which
 * is why icon-and-text is the default and dropping the word is something you ask for.
 *
 * The words are the outcome, not the noun: "passed" against "failed", both naming how a finished
 * run ended, "running" for one still deciding. Repeating the subject on every healthy row —
 * "checks passed" — is the noise worth avoiding; naming the outcome is not.
 *
 * The accessible name is on the wrapper either way, so turning the word off shrinks the row
 * without taking the state away from a screen reader.
 */
function ChecksItem({ summary, label }: { summary: CheckSummary; label: boolean }) {
  const { t } = useTranslation();
  return (
    <View
      style={styles.item}
      accessibilityLabel={t(CHECK_STATE_ACCESSIBLE_KEYS[summary.state])}
      testID={`sidebar-workspace-checks-${summary.state}`}
    >
      <CheckIndicator summary={summary} size={META_ICON_SIZE} />
      {label ? (
        <Text style={checksTextStyle(summary.state)} numberOfLines={1}>
          {t(CHECK_STATE_LABEL_KEYS[summary.state])}
        </Text>
      ) : null}
    </View>
  );
}

const CHECK_STATE_LABEL_KEYS = {
  passed: "workspace.git.pr.checksSummary.passedLabel",
  failed: "workspace.git.pr.checksSummary.failedLabel",
  running: "workspace.git.pr.checksSummary.runningLabel",
} as const;

const CHECK_STATE_ACCESSIBLE_KEYS = {
  passed: "workspace.git.pr.checksSummary.passedAccessible",
  failed: "workspace.git.pr.checksSummary.failedAccessible",
  running: "workspace.git.pr.checksSummary.runningAccessible",
} as const;

/**
 * A running service, named. It is the one item on the line whose text is arbitrary — everything
 * else is a number, a short word, or a host label the user already picked — so it is also the
 * only one allowed to shrink, and it truncates rather than pushing the line past the row.
 *
 * A failed health check turns the whole item danger, glyph and name together. Colouring only the
 * glyph would leave the name reading as fine, and the name is the part you look at.
 */
function ServiceItem({ summary }: { summary: WorkspaceServiceSummary }) {
  const { t } = useTranslation();
  const unhealthy = summary.health === "unhealthy";
  return (
    <View
      style={styles.serviceItem}
      accessibilityLabel={t(workspaceServiceLabelKey(summary), { name: summary.name })}
      testID={unhealthy ? "workspace-service-unhealthy" : "workspace-service"}
    >
      <ThemedGlobe size={META_ICON_SIZE} uniProps={unhealthy ? dangerMapping : successMapping} />
      <Text style={unhealthy ? styles.serviceNameUnhealthy : styles.serviceName} numberOfLines={1}>
        {summary.name}
      </Text>
    </View>
  );
}

const successMapping = (theme: Theme) => ({ color: theme.colors.statusSuccess });

const PR_STATE_LABEL_KEYS = {
  merged: "workspace.git.pr.states.merged",
  closed: "workspace.git.pr.states.closed",
} as const;

function pressableItemStyle({ pressed }: { pressed: boolean }) {
  return [styles.item, pressed && styles.itemPressed];
}

const styles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      minWidth: 0,
    },
    item: {
      flexDirection: "row",
      alignItems: "center",
      gap: 3,
      minWidth: 0,
      flexShrink: 0,
    },
    identityItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: 3,
      minWidth: 0,
      flexShrink: 1,
    },
    identityIcon: {
      flexShrink: 0,
    },
    identityText: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
      flexShrink: 1,
    },
    diffItem: {
      height: 16,
      flexShrink: 0,
      justifyContent: "center",
    },
    itemPressed: {
      opacity: 0.82,
    },
    // Shrinks at the same weight as the service name: both are arbitrary text somebody chose, so
    // a crowded line takes from the two of them in proportion rather than emptying one of them.
    // The host badge still gives up its space before either — see `flexShrink` in host-badge.tsx.
    labels: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      minWidth: 0,
      flexShrink: 1,
    },
    labelsLeading: {
      marginLeft: -WORKSPACE_LABEL_CHIP_INSET,
    },
    // The one item that gives way when the line runs out of room — see `ServiceItem`.
    serviceItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: 3,
      minWidth: 0,
      flexShrink: 1,
    },
    serviceName: {
      color: theme.colors.statusSuccess,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
      flexShrink: 1,
    },
    serviceNameUnhealthy: {
      color: theme.colors.statusDanger,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
      flexShrink: 1,
    },
    prText: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
      flexShrink: 0,
    },
    prTextHovered: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
      flexShrink: 0,
    },
    // Matches the indicator — see COLOR_MAPPINGS in check-indicator.tsx.
    checksTextPassed: {
      color: theme.colors.statusSuccess,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
      flexShrink: 0,
    },
    checksTextFailed: {
      color: theme.colors.statusDanger,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
      flexShrink: 0,
    },
    checksTextRunning: {
      color: theme.colors.statusWarning,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
      flexShrink: 0,
    },
  };
});

// Read inside render, never into a module-scope table: touching `styles.x` at module load
// materializes the Unistyles proxy before the persisted theme has resolved, and the style
// freezes on whatever theme happened to be active first. See docs/unistyles.md.
function checksTextStyle(state: CheckSummaryState) {
  if (state === "failed") return styles.checksTextFailed;
  if (state === "running") return styles.checksTextRunning;
  return styles.checksTextPassed;
}
