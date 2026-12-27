import type { Theme } from "@/styles/theme";
import { StatusIcon } from "@/components/status-icon";
import { isIOS } from "@/constants/platform";
import { useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import Check from "lucide-react-native/icons/check";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import invariant from "tiny-invariant";
import { getPanelRegistration, type PanelIconProps } from "@/panels/panel-registry";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { hasUnsavedDraft, useDraftStore } from "@/stores/draft-store";
import { usePanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import type { WorkspaceRef } from "@/workspace/ref";

export interface WorkspaceTabPresentation {
  key: string;
  kind: WorkspaceTabDescriptor["kind"];
  label: string;
  subtitle: string;
  tooltip: string;
  modified: boolean;
  showCloseButton: boolean;
  titleState: "ready" | "loading";
  icon: React.ComponentType<PanelIconProps>;
  statusBucket: SidebarStateBucket | null;
}

interface WorkspaceTabPresentationResolverProps {
  tab: WorkspaceTabDescriptor;
  workspace: WorkspaceRef;
  children: (presentation: WorkspaceTabPresentation) => ReactNode;
}

type WorkspaceTabPresentationResolverInnerProps = WorkspaceTabPresentationResolverProps & {
  registration: NonNullable<ReturnType<typeof getPanelRegistration>>;
};

export function WorkspaceTabPresentationResolver({
  tab,
  workspace,
  children,
}: WorkspaceTabPresentationResolverProps): ReactElement {
  const registration = getPanelRegistration(tab.kind);
  invariant(registration, `No panel registration for kind: ${tab.kind}`);

  return (
    <WorkspaceTabPresentationResolverInner
      key={`${tab.key}:${tab.kind}`}
      registration={registration}
      tab={tab}
      workspace={workspace}
    >
      {children}
    </WorkspaceTabPresentationResolverInner>
  );
}

function WorkspaceTabPresentationResolverInner({
  registration,
  tab,
  workspace,
  children,
}: WorkspaceTabPresentationResolverInnerProps): ReactElement {
  const { serverId, workspaceId } = workspace;
  const descriptor = registration.useDescriptor(tab.target as never, {
    serverId,
    workspaceId,
    tabId: tab.tabId,
  });
  const attributes = usePanelInstanceAttributes({ workspace, tabId: tab.tabId });

  const draftKey =
    tab.target.kind === "draft"
      ? buildDraftStoreKey({ serverId, agentId: "", draftId: tab.target.draftId })
      : null;
  const draftModified = useDraftStore(
    (state) => draftKey !== null && hasUnsavedDraft(state, draftKey),
  );
  const modified = attributes.modified || draftModified;
  const label = attributes.title ?? descriptor.label;
  const tooltip = attributes.title ?? descriptor.tooltip;

  const presentation = useMemo(
    () => ({
      key: tab.key,
      kind: tab.kind,
      label,
      subtitle: descriptor.subtitle,
      tooltip,
      modified,
      showCloseButton: registration.showCloseButton,
      titleState: descriptor.titleState,
      icon: descriptor.icon,
      statusBucket: descriptor.statusBucket,
    }),
    [
      descriptor.icon,
      label,
      tooltip,
      descriptor.statusBucket,
      descriptor.subtitle,
      descriptor.titleState,
      tab.key,
      tab.kind,
      modified,
      registration.showCloseButton,
    ],
  );

  return <>{children(presentation)}</>;
}

interface WorkspaceTabIconProps {
  presentation: WorkspaceTabPresentation;
  active?: boolean;
  size?: number;
  strokeWidth?: number;
  statusDotBorderColor?: string;
  /**
   * The surface this icon is sitting on, so the running ring can knock out of it. This icon is
   * shared by the desktop tab strip, the tab switcher trigger, the split drag chip and the
   * subagents track, which are on different surfaces and some of which change surface on hover —
   * it cannot work the colour out for itself.
   */
  backdrop: SurfaceBackdrop;
}

const ThemedCheckIcon = withUnistyles(Check);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
export function WorkspaceTabIcon({
  presentation,
  active = false,
  size = 14,
  strokeWidth,
  statusDotBorderColor,
  backdrop,
}: WorkspaceTabIconProps): ReactElement {
  const Icon = presentation.icon;
  const iconColor = active ? styles.iconActive.color : styles.iconInactive.color;
  return (
    <StatusIcon
      statusBucket={presentation.statusBucket}
      size={size}
      statusDotBorderColor={statusDotBorderColor}
      backdrop={backdrop}
    >
      <Icon size={size} color={iconColor} strokeWidth={strokeWidth} />
    </StatusIcon>
  );
}

interface WorkspaceTabOptionRowProps {
  presentation: WorkspaceTabPresentation;
  selected: boolean;
  active: boolean;
  onPress: () => void;
  trailingAccessory?: ReactNode;
}

export function WorkspaceTabOptionRow({
  presentation,
  selected,
  active,
  onPress,
  trailingAccessory,
}: WorkspaceTabOptionRowProps): ReactElement {
  const { t } = useTranslation();
  const isOptionActive = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) =>
      Boolean(hovered) || pressed || active,
    [active],
  );
  const pressableStyle = useCallback(
    (state: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.optionMainPressable,
      isOptionActive(state) && styles.optionRowActive,
    ],
    [isOptionActive],
  );
  const optionRowStyle = useMemo(
    () => [styles.optionRow, active && styles.optionRowActive],
    [active],
  );
  const showSubtitle =
    isIOS &&
    presentation.titleState === "ready" &&
    presentation.subtitle.length > 0 &&
    presentation.subtitle !== presentation.label;
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  return (
    <View style={optionRowStyle}>
      <Pressable
        onPress={onPress}
        style={pressableStyle}
        accessibilityRole={isIOS ? "button" : undefined}
        accessibilityState={isIOS ? accessibilityState : undefined}
      >
        {(state) => {
          const optionActive = isOptionActive(state);
          return (
            <>
              <View style={styles.optionLeadingSlot}>
                <WorkspaceTabIcon
                  presentation={presentation}
                  size={isIOS ? 20 : 14}
                  active={selected || active}
                  backdrop={optionActive ? "surfaceSelected" : "surface0"}
                />
              </View>
              <View style={styles.optionContent}>
                <Text numberOfLines={1} style={styles.optionLabel}>
                  {presentation.titleState === "loading"
                    ? t("workspace.tabs.loading")
                    : presentation.label}
                </Text>
                {showSubtitle ? (
                  <Text style={styles.optionSubtitle} numberOfLines={1} ellipsizeMode="middle">
                    {presentation.subtitle}
                  </Text>
                ) : null}
              </View>
            </>
          );
        }}
      </Pressable>
      {presentation.modified ? (
        <View style={styles.optionModifiedDot} accessibilityLabel={t("workspace.tabs.modified")} />
      ) : null}
      {selected ? (
        <View style={styles.optionTrailingSlot}>
          <ThemedCheckIcon size={16} uniProps={mutedColorMapping} />
        </View>
      ) : null}
      {trailingAccessory ? (
        <View style={styles.optionTrailingAccessorySlot}>{trailingAccessory}</View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  iconActive: {
    color: theme.colors.foreground,
  },
  iconInactive: {
    color: theme.colors.foregroundMuted,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: isIOS ? 52 : 36,
    gap: theme.spacing[2],
    paddingHorizontal: isIOS ? theme.spacing[2] : theme.spacing[1],
    paddingVertical: isIOS ? 0 : theme.spacing[1],
    borderRadius: 0,
    marginHorizontal: isIOS ? 0 : theme.spacing[1],
    marginBottom: isIOS ? 0 : theme.spacing[1],
  },
  optionMainPressable: {
    flex: 1,
    minWidth: 0,
    minHeight: isIOS ? 52 : undefined,
    flexDirection: "row",
    alignItems: "center",
    gap: isIOS ? theme.spacing[3] : theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
  optionRowActive: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  optionLeadingSlot: {
    width: isIOS ? 20 : 16,
    alignItems: "center",
    justifyContent: "center",
  },
  optionContent: {
    flex: 1,
    flexShrink: 1,
    gap: isIOS ? theme.spacing[0.5] : undefined,
  },
  optionLabel: {
    fontSize: isIOS ? theme.fontSize.lg : theme.fontSize.base,
    color: theme.colors.foreground,
  },
  optionSubtitle: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  optionTrailingSlot: {
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  optionModifiedDot: {
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
  },
  optionTrailingAccessorySlot: {
    alignItems: "center",
    justifyContent: "center",
  },
}));
