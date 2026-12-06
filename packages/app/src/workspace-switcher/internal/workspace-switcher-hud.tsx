import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import GitBranch from "lucide-react-native/icons/git-branch";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Modal } from "@/components/ui/modal";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ProjectIconView } from "@/components/project-icon-view";
import { StatusIcon } from "@/components/status-icon";
import { isWeb } from "@/constants/platform";
import { PullRequestStateIcon } from "@/git/pull-request-state-icon";
import { useAppSettings, type WorkspaceTitleSource } from "@/hooks/use-settings";
import { useCompactTimeAgo } from "@/hooks/use-time-ago";
import type { HostBadgeModel } from "@/hosts/appearance";
import { HostBadge, HOST_BADGE_ICON_SIZE } from "@/hosts/host-badge";
import { useHostBadges } from "@/hosts/use-host-badges";
import {
  createChordMatcher,
  getDisplayPlatform,
  useHardwareKeyboardPresent,
  useKeybindings,
  useOverlayRegistration,
  type KeyboardInputEvent,
} from "@/keyboard";
import { getWorkspaceSwitcherCycleKey } from "@/core-actions";
import { OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { createProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { useHosts } from "@/runtime/host-runtime";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import { formatShortcut } from "@/utils/format-shortcut";
import { projectIconPlaceholderLabelFromDisplayName } from "@/utils/project-display-name";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { useWorkspaceStatus } from "@/workspace-status";
import type { SwitcherWorkspaceCandidate } from "./candidates";
import { resolveSwitcherHudKeyAction } from "./hud-key-action";
import {
  getWorkspaceSwitcherSnapshot,
  subscribeWorkspaceSwitcher,
  workspaceSwitcherSession,
} from "./runtime";
import type { SwitcherReleaseModifier } from "./session";

const SWITCHER_OVERLAY_KEYS = [
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "Enter",
  "Escape",
  "1",
  "2",
  "3",
  "4",
  "5",
] as const;

const PROJECT_ICON_SIZE = 22;
const META_ICON_SIZE = HOST_BADGE_ICON_SIZE;

const ThemedGitBranch = withUnistyles(GitBranch);
const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function formatReleaseModifierLabel(modifier: SwitcherReleaseModifier): string {
  const os = getShortcutOs();
  switch (modifier) {
    case "Control":
      return formatShortcut(["ctrl"], os);
    case "Alt":
      return formatShortcut(["alt"], os);
    case "Meta":
      return formatShortcut(["mod"], os);
  }
}

function resolveActiveSwitcherRowId(
  prefix: string,
  itemCount: number,
  selectedIndex: number,
): string | undefined {
  if (itemCount === 0 || selectedIndex < 0 || selectedIndex >= itemCount) {
    return undefined;
  }
  return `${prefix}-row-${selectedIndex}`;
}

export function WorkspaceSwitcherHud() {
  const { t } = useTranslation();
  const snapshot = useSyncExternalStore(
    subscribeWorkspaceSwitcher,
    getWorkspaceSwitcherSnapshot,
    getWorkspaceSwitcherSnapshot,
  );
  const visible = snapshot.phase === "visible";
  const modalLayer = useGlobalOverlayLayer("modal", visible);
  const shortcutsAvailable = useHardwareKeyboardPresent();
  const bindings = useKeybindings();

  const openerElementRef = useRef<HTMLElement | null>(null);
  const wasVisibleRef = useRef(false);
  if (visible && !wasVisibleRef.current && isWeb && typeof document !== "undefined") {
    openerElementRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasVisibleRef.current = visible;

  const restoreFocusRef = useRef({
    focus() {
      if (!isWeb) return;
      if (getWorkspaceSwitcherSnapshot().lastCloseReason === "commit") return;
      const opener = openerElementRef.current;
      if (opener && typeof document !== "undefined" && document.contains(opener)) {
        opener.focus();
      }
    },
  });

  const [chord] = useState(createChordMatcher);
  const resetChordState = chord.reset;

  useEffect(() => {
    if (!visible) {
      resetChordState();
      return;
    }
    if (isWeb && typeof window !== "undefined") {
      // Pull focus back into the host window when triggered while an embedded <webview> had focus.
      window.focus();
    }
    return resetChordState;
  }, [resetChordState, visible]);

  const commitSelected = useCallback(() => {
    workspaceSwitcherSession.commitSelected();
  }, []);

  const commitIndex = useCallback((index: number) => {
    workspaceSwitcherSession.commitIndex(index);
  }, []);

  const handleCancel = useCallback(() => {
    workspaceSwitcherSession.cancel();
  }, []);

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent): boolean => {
      const action = resolveSwitcherHudKeyAction({
        event,
        bindings,
        platform: getDisplayPlatform(),
        chord,
      });
      if (action.kind === "none") {
        return false;
      }
      event.preventDefault();
      switch (action.kind) {
        case "cancel":
          handleCancel();
          return true;
        case "chord-pending":
          return true;
        case "commit-selected":
          commitSelected();
          return true;
        case "commit-index":
          commitIndex(action.index);
          return true;
        case "step":
          workspaceSwitcherSession.step(action.delta);
          return true;
      }
    },
    [bindings, chord, commitIndex, commitSelected, handleCancel],
  );

  const overlayHandle = useOverlayRegistration({
    active: visible,
    layer: modalLayer,
    keys: SWITCHER_OVERLAY_KEYS,
    onKeyDown: handleOverlayKeyDown,
    restoreFocusRef,
  });

  const hosts = useHosts();
  const hostBadgeByServerId = useHostBadges({ enabled: visible && hosts.length > 1 });
  const iconTargets = useMemo(() => {
    if (!visible) return [];
    const seen = new Set<string>();
    const targets = [];
    for (const item of snapshot.items) {
      const key = `${item.projectViewKey}:${item.serverId}:${item.projectId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const target = createProjectIconTarget({
        projectViewKey: item.projectViewKey,
        placement: {
          serverId: item.serverId,
          projectId: item.projectId,
          iconWorkingDir: item.repoRoot,
          customIconRevision: item.customIconRevision,
          iconRevision: item.iconRevision,
        },
      });
      if (target) targets.push(target);
    }
    return targets;
  }, [snapshot.items, visible]);
  const iconDataByProjectViewKey = useProjectIcons({ projects: iconTargets });
  const {
    settings: { workspaceTitleSource },
  } = useAppSettings();
  const rowIdPrefix = useId();

  if (!visible) {
    return null;
  }

  const activeRowId = resolveActiveSwitcherRowId(
    rowIdPrefix,
    snapshot.items.length,
    snapshot.selectedIndex,
  );

  const releaseLabel =
    snapshot.mode === "hold" && snapshot.releaseModifier
      ? formatReleaseModifierLabel(snapshot.releaseModifier)
      : null;
  const cycleKey =
    snapshot.mode === "hold"
      ? getWorkspaceSwitcherCycleKey({ platform: getDisplayPlatform(), bindings })
      : null;
  const cycleKeyLabel = cycleKey
    ? formatShortcut([cycleKey], getShortcutOs())
    : t("workspaceSwitcher.hints.cycleKey");

  return (
    <OverlayLayerProvider layer={modalLayer}>
      <Modal visible transparent animationType="none" onRequestClose={handleCancel}>
        <View style={styles.overlay}>
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel={t("common.actions.close")}
            style={styles.backdrop}
            onPress={handleCancel}
            testID="workspace-switcher-backdrop"
          />
          <View
            ref={overlayHandle.ref}
            testID="workspace-switcher-hud"
            accessibilityRole="menu"
            accessibilityLabel={t("workspaceSwitcher.title")}
            aria-activedescendant={activeRowId}
            tabIndex={isWeb ? -1 : undefined}
            style={styles.card}
          >
            <View style={styles.header}>
              <Text style={styles.headerTitle} numberOfLines={1}>
                {t("workspaceSwitcher.title")}
              </Text>
            </View>

            {snapshot.items.length === 0 ? (
              <View style={styles.emptyState}>
                <Text style={styles.emptyText}>{t("workspaceSwitcher.empty")}</Text>
              </View>
            ) : (
              <View style={styles.list} testID="workspace-switcher-list">
                {snapshot.items.map((item, index) => (
                  <WorkspaceSwitcherRow
                    key={item.workspaceKey}
                    rowId={`${rowIdPrefix}-row-${index}`}
                    item={item}
                    index={index}
                    selected={index === snapshot.selectedIndex}
                    showKeycap={shortcutsAvailable}
                    workspaceTitleSource={workspaceTitleSource}
                    iconDataUri={iconDataByProjectViewKey.get(item.projectViewKey) ?? null}
                    hostBadge={hostBadgeByServerId.get(item.serverId) ?? null}
                    onCommit={commitIndex}
                  />
                ))}
              </View>
            )}

            {shortcutsAvailable && snapshot.items.length > 0 ? (
              <View style={styles.footer} testID="workspace-switcher-footer">
                <View style={styles.footerGroup}>
                  <FooterHint keyLabel={cycleKeyLabel} label={t("workspaceSwitcher.hints.cycle")} />
                  {snapshot.items.length > 1 ? (
                    <FooterHint
                      keyLabel={`1–${snapshot.items.length}`}
                      label={t("workspaceSwitcher.hints.jump")}
                    />
                  ) : null}
                </View>
                <View style={styles.footerGroup}>
                  {releaseLabel ? (
                    <FooterHint
                      keyLabel={t("workspaceSwitcher.hints.releaseKey", {
                        modifier: releaseLabel,
                      })}
                      label={t("workspaceSwitcher.hints.switch")}
                    />
                  ) : (
                    <FooterHint
                      keyLabel={formatShortcut(["Enter"], getShortcutOs())}
                      label={t("workspaceSwitcher.hints.switch")}
                    />
                  )}
                  <FooterHint
                    keyLabel={formatShortcut(["Esc"], getShortcutOs())}
                    label={t("workspaceSwitcher.hints.cancel")}
                  />
                </View>
              </View>
            ) : null}
          </View>
        </View>
      </Modal>
    </OverlayLayerProvider>
  );
}

const FooterHint = memo(function FooterHint({
  keyLabel,
  label,
}: {
  keyLabel: string;
  label: string;
}) {
  return (
    <View style={styles.footerHint}>
      <View style={styles.footerKeyBadge}>
        <Text style={styles.footerKeyText} numberOfLines={1}>
          {keyLabel}
        </Text>
      </View>
      <Text style={styles.footerLabel} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
});

const RelativeActivityTime = memo(function RelativeActivityTime({ date }: { date: Date | null }) {
  const label = useCompactTimeAgo(date);
  if (!label) return null;
  return (
    <Text style={styles.timeText} numberOfLines={1}>
      {label}
    </Text>
  );
});

const WorkspaceSwitcherRow = memo(function WorkspaceSwitcherRow({
  rowId,
  item,
  index,
  selected,
  showKeycap,
  workspaceTitleSource,
  iconDataUri,
  hostBadge,
  onCommit,
}: {
  rowId: string;
  item: SwitcherWorkspaceCandidate;
  index: number;
  selected: boolean;
  showKeycap: boolean;
  workspaceTitleSource: WorkspaceTitleSource;
  iconDataUri: string | null;
  hostBadge: HostBadgeModel | null;
  onCommit: (index: number) => void;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const statusBucket = useWorkspaceStatus(item.serverId, item.workspaceId);

  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const handlePress = useCallback(() => onCommit(index), [index, onCommit]);

  const primaryLabel =
    workspaceTitleSource === "branch" ? (item.currentBranch ?? item.title) : item.title;
  const initial = projectIconPlaceholderLabelFromDisplayName(item.projectName)
    .charAt(0)
    .toUpperCase();
  let backdrop: SurfaceBackdrop = "surface0";
  let rowStateStyle = null;
  if (selected) {
    backdrop = "surfaceSelected";
    rowStateStyle = styles.rowSelected;
  } else if (isHovered) {
    backdrop = "surfaceHover";
    rowStateStyle = styles.rowHovered;
  }
  const showBranch = Boolean(
    item.currentBranch &&
    (workspaceTitleSource !== "branch" || item.currentBranch !== primaryLabel),
  );
  const prNumber = item.prHint?.number ?? item.changeRequestNumber;
  const accessibilityState = useMemo(() => ({ selected }), [selected]);

  return (
    <View
      style={styles.rowHoverEnvelope}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        nativeID={rowId}
        accessibilityRole="menuitem"
        accessibilityState={accessibilityState}
        aria-selected={selected}
        tabIndex={isWeb ? -1 : undefined}
        testID={`workspace-switcher-row-${item.workspaceKey}`}
        onPress={handlePress}
        style={[styles.row, rowStateStyle]}
        highlightStyle={styles.rowPressed}
      >
        <View style={styles.leadingSlot}>
          <StatusIcon statusBucket={statusBucket} size={PROJECT_ICON_SIZE} backdrop={backdrop}>
            <ProjectIconView
              iconDataUri={iconDataUri}
              initial={initial}
              projectViewKey={item.projectViewKey}
              size={PROJECT_ICON_SIZE}
              textStyle={styles.projectIconFallbackText}
            />
          </StatusIcon>
        </View>

        <View style={styles.contentColumn}>
          <Text style={styles.rowTitle} numberOfLines={1}>
            {primaryLabel}
          </Text>
          <View style={styles.metaRow}>
            <Text style={styles.metaText} numberOfLines={1}>
              {item.projectName}
            </Text>
            {showBranch && item.currentBranch ? (
              <>
                <Text style={styles.metaSeparator}>·</Text>
                <View style={styles.metaItem}>
                  <ThemedGitBranch size={META_ICON_SIZE} uniProps={mutedIconMapping} />
                  <Text style={styles.metaBranchText} numberOfLines={1}>
                    {item.currentBranch}
                  </Text>
                </View>
              </>
            ) : null}
            {prNumber !== null ? (
              <>
                <Text style={styles.metaSeparator}>·</Text>
                <View style={styles.metaPrItem}>
                  {item.prHint ? (
                    <PullRequestStateIcon state={item.prHint.state} size={META_ICON_SIZE} />
                  ) : (
                    <ThemedGitPullRequest size={META_ICON_SIZE} uniProps={mutedIconMapping} />
                  )}
                  <Text style={styles.metaPrText} numberOfLines={1}>
                    #{prNumber}
                  </Text>
                </View>
              </>
            ) : null}
            {hostBadge ? (
              <>
                <Text style={styles.metaSeparator}>·</Text>
                <HostBadge badge={hostBadge} />
              </>
            ) : null}
          </View>
        </View>

        <View style={styles.trailingSlot}>
          <RelativeActivityTime date={item.activityAt} />
          {showKeycap ? (
            <View
              style={[styles.keycap, selected && styles.keycapSelected]}
              testID={`workspace-switcher-keycap-${index + 1}`}
            >
              <Text style={[styles.keycapText, selected && styles.keycapTextSelected]}>
                {index + 1}
              </Text>
            </View>
          ) : null}
        </View>
      </PressHighlight>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  overlay: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingBottom: theme.spacing[16],
    paddingHorizontal: theme.spacing[4],
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.36)",
  },
  card: {
    width: 520,
    maxWidth: "100%",
    borderWidth: 1,
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.xl,
    overflow: "hidden",
    backgroundColor: theme.colors.surface0,
    ...theme.shadow.lg,
  },
  header: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  headerTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 16,
  },
  list: {
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[2],
    gap: theme.spacing[0.5],
  },
  rowHoverEnvelope: {
    position: "relative",
  },
  row: {
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  rowHovered: {
    backgroundColor: theme.colors.surfaceHover,
  },
  rowSelected: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  rowPressed: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  leadingSlot: {
    width: PROJECT_ICON_SIZE,
    height: PROJECT_ICON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  projectIconFallbackText: {
    fontSize: 11,
  },
  contentColumn: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  rowTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    lineHeight: 20,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
  },
  metaText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    flexShrink: 0,
  },
  metaSeparator: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    flexShrink: 0,
  },
  metaItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 0,
    flexShrink: 1,
  },
  metaBranchText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    flexShrink: 1,
  },
  metaPrItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  metaPrText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    flexShrink: 0,
  },
  trailingSlot: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  timeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    fontVariant: ["tabular-nums"],
  },
  keycap: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.base,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  keycapSelected: {
    borderColor: theme.colors.borderFocus,
    backgroundColor: theme.colors.surface0,
  },
  keycapText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    lineHeight: 14,
    fontVariant: ["tabular-nums"],
  },
  keycapTextSelected: {
    color: theme.colors.foreground,
  },
  emptyState: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
    alignItems: "center",
    justifyContent: "center",
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  footerGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    flexShrink: 1,
  },
  footerHint: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  footerKeyBadge: {
    minHeight: 20,
    paddingHorizontal: theme.spacing[1.5],
    borderRadius: theme.borderRadius.base,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    alignItems: "center",
    justifyContent: "center",
  },
  footerKeyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 14,
  },
  footerLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
  },
}));
