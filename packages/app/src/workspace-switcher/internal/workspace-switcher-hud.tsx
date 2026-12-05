import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { GitBranch, GitPullRequest } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Modal } from "@/components/ui/modal";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ProjectIconView } from "@/components/project-icon-view";
import { StatusIcon } from "@/components/status-icon";
import { isWeb } from "@/constants/platform";
import { PullRequestStateIcon } from "@/git/pull-request-state-icon";
import { useKeyboardShortcutOverrides } from "@/hooks/use-keyboard-shortcut-overrides";
import { useAppSettings, type WorkspaceTitleSource } from "@/hooks/use-settings";
import { useCompactTimeAgo } from "@/hooks/use-time-ago";
import type { HostBadgeModel } from "@/hosts/appearance";
import { HostBadge, HOST_BADGE_ICON_SIZE } from "@/hosts/host-badge";
import { useHostBadges } from "@/hosts/use-host-badges";
import {
  useHardwareKeyboardPresent,
  useOverlayRegistration,
  usesDesktopBindings,
  type KeyboardInputEvent,
} from "@/keyboard";
import {
  buildEffectiveBindings,
  getWorkspaceSwitcherCycleKey,
  resolveKeyboardShortcut,
} from "@/keyboard/keyboard-shortcuts";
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

function parseQuickDigit(event: KeyboardInputEvent): number | null {
  const codeMatch = /^(?:Digit|Numpad)([1-5])$/.exec(event.code);
  if (codeMatch) {
    return Number(codeMatch[1]);
  }
  if (/^[1-5]$/.test(event.key)) {
    return Number(event.key);
  }
  return null;
}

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
  const { overrides } = useKeyboardShortcutOverrides();
  const bindings = useMemo(() => buildEffectiveBindings(overrides), [overrides]);
  const isMac = getShortcutOs() === "mac";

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

  useEffect(() => {
    if (!visible) return;
    if (isWeb && typeof window !== "undefined") {
      // Pull focus back into the host window when triggered while an embedded <webview> had focus.
      window.focus();
    }
  }, [visible]);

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
      if (event.key === "Escape" || event.code === "Escape") {
        event.preventDefault();
        handleCancel();
        return true;
      }
      if (event.key === "Enter" || event.code === "Enter") {
        event.preventDefault();
        commitSelected();
        return true;
      }
      if (event.key === "ArrowDown" || event.code === "ArrowDown") {
        event.preventDefault();
        workspaceSwitcherSession.step(1);
        return true;
      }
      if (event.key === "ArrowUp" || event.code === "ArrowUp") {
        event.preventDefault();
        workspaceSwitcherSession.step(-1);
        return true;
      }
      if (event.key === "Tab" || event.code === "Tab") {
        event.preventDefault();
        workspaceSwitcherSession.step(event.shiftKey ? -1 : 1);
        return true;
      }

      const digit = parseQuickDigit(event);
      if (digit !== null) {
        event.preventDefault();
        commitIndex(digit - 1);
        return true;
      }

      // Support repeated taps of the active switcher binding (for example Alt+` / Alt+Shift+`
      // on web, or any custom rebind) while the HUD is open.
      const resolved = resolveKeyboardShortcut({
        event,
        context: {
          isMac,
          usesDesktopBindings,
          focusScope: "other",
          commandCenterOpen: false,
        },
        chordState: { candidateIndices: [], step: 0, timeoutId: null },
        onChordReset: () => {},
        bindings,
      });
      if (
        resolved.match?.action === "workspace.switcher.cycle" &&
        resolved.match.payload &&
        "delta" in resolved.match.payload
      ) {
        event.preventDefault();
        workspaceSwitcherSession.step(resolved.match.payload.delta);
        return true;
      }

      return false;
    },
    [bindings, commitIndex, commitSelected, handleCancel, isMac],
  );

  const setOverlayScope = useOverlayRegistration({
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

  if (!visible) {
    return null;
  }

  const releaseLabel =
    snapshot.mode === "hold" && snapshot.releaseModifier
      ? formatReleaseModifierLabel(snapshot.releaseModifier)
      : null;
  const cycleKey =
    snapshot.mode === "hold"
      ? getWorkspaceSwitcherCycleKey({ isMac, usesDesktopBindings, bindings })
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
            ref={setOverlayScope}
            testID="workspace-switcher-hud"
            accessibilityRole="menu"
            accessibilityLabel={t("workspaceSwitcher.title")}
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
  item,
  index,
  selected,
  showKeycap,
  workspaceTitleSource,
  iconDataUri,
  hostBadge,
  onCommit,
}: {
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
        accessibilityRole="menuitem"
        accessibilityState={accessibilityState}
        aria-selected={selected}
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
