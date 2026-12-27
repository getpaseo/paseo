import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { type ReactElement, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { useMutation } from "@tanstack/react-query";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ExternalLink from "lucide-react-native/icons/external-link";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { EditorTargetIcon } from "@/components/icons/editor-target-icon";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/contexts/toast-context";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  resolvePreferredEditorIds,
  togglePreferredEditorId,
  usePreferredEditor,
} from "@/hooks/use-preferred-editor";
import { openExternalUrl } from "@/utils/open-external-url";
import { isAbsolutePath } from "@/utils/path";
import { isWeb } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import { openDesktopTarget, useDesktopOpenTargets } from "@/workspace/desktop-open-targets";
import { resolveWorkspaceFilePaths, type WorkspaceFileLocation } from "@/workspace/file-open";
import { planWorkspaceOpenTargets } from "@/workspace/open-in-editor/planner";
import type { Theme } from "@/styles/theme";
import { ForgeBrandIcon } from "@/git/forge-icon";
import { getForgePresentation } from "@/git/forge";
import { HEADER_CONTROL_HEIGHT } from "@/components/ui/control-geometry";
import { extraMutedIconColorMapping } from "@/components/ui/icon-button-chrome";

interface WorkspaceOpenInEditorButtonProps {
  serverId: string;
  cwd: string;
  projectId: string | null;
  activeFile?: WorkspaceFileLocation | null;
  hideLabels?: boolean;
}

interface OpenTarget {
  id: string;
  label: string;
  icon: ReactElement;
  onOpen: () => Promise<void> | void;
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedEditorTargetIcon = withUnistyles(EditorTargetIcon);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedExternalLink = withUnistyles(ExternalLink);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function renderForgeOpenTargetIcon(icon: string): ReactElement {
  return <ForgeBrandIcon iconKind={icon} size={16} uniProps={mutedColorMapping} />;
}

interface OpenTargetMenuItemProps {
  target: OpenTarget;
  isSelected: boolean;
  onToggle: (target: OpenTarget) => void;
}

function OpenTargetMenuItem({ target, isSelected, onToggle }: OpenTargetMenuItemProps) {
  const handleToggle = useCallback(() => onToggle(target), [onToggle, target]);
  return (
    <DropdownMenuCheckboxItem
      testID={`workspace-open-in-editor-item-${target.id}`}
      leading={target.icon}
      checked={isSelected}
      onToggle={handleToggle}
    >
      {target.label}
    </DropdownMenuCheckboxItem>
  );
}

interface CollapsedOpenTargetMenuItemProps {
  target: OpenTarget;
  isSelected: boolean;
  onSelect: (target: OpenTarget) => void;
}

function CollapsedOpenTargetMenuItem({
  target,
  isSelected,
  onSelect,
}: CollapsedOpenTargetMenuItemProps) {
  const handleSelect = useCallback(() => onSelect(target), [onSelect, target]);
  return (
    <DropdownMenuItem
      testID={`workspace-open-in-editor-item-${target.id}`}
      leading={target.icon}
      selected={isSelected}
      onSelect={handleSelect}
    >
      {target.label}
    </DropdownMenuItem>
  );
}

interface OpenTargetActionButtonProps {
  target: OpenTarget;
  accessibilityLabel: string;
  openLabel: string;
  testID: string;
  iconOnly: boolean;
  isCompact: boolean;
  showDivider: boolean;
  isSpinning: boolean;
  disabled: boolean;
  onOpen: (target: OpenTarget) => void;
}

function OpenTargetActionButton({
  target,
  accessibilityLabel,
  openLabel,
  testID,
  iconOnly,
  isCompact,
  showDivider,
  isSpinning,
  disabled,
  onOpen,
}: OpenTargetActionButtonProps) {
  const handlePress = useCallback(() => onOpen(target), [onOpen, target]);
  const pressableStyle = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => [
      iconOnly ? styles.splitButtonPrimaryIconOnly : styles.splitButtonPrimary,
      !iconOnly && (isCompact ? styles.splitButtonPrimaryCompact : styles.splitButtonPrimaryWide),
      showDivider && styles.splitButtonDivider,
      (Boolean(hovered) || pressed) && styles.splitButtonPrimaryHovered,
      disabled && styles.splitButtonPrimaryDisabled,
    ],
    [iconOnly, isCompact, showDivider, disabled],
  );

  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild triggerRefProp="ref">
        <Pressable
          testID={testID}
          style={pressableStyle}
          onPress={handlePress}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
        >
          {isSpinning ? (
            <ThemedLoadingSpinner
              size="small"
              uniProps={foregroundColorMapping}
              style={styles.splitButtonSpinnerOnly}
            />
          ) : (
            <View style={styles.splitButtonContent}>
              {target.icon}
              {!iconOnly && <Text style={styles.splitButtonText}>{openLabel}</Text>}
            </View>
          )}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={6}>
        <Text style={styles.tooltipText}>{accessibilityLabel}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const OPEN_IN_EDITOR_PAGE_ID = "workspace-open-in-editor";

function useWorkspaceOpenInEditorModel({
  serverId,
  cwd,
  projectId,
  activeFile,
}: {
  serverId: string;
  cwd: string;
  projectId: string | null;
  activeFile?: WorkspaceFileLocation | null;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isLocalDaemon = useIsLocalDaemon(serverId);
  const { preferredEditorIds, updatePreferredEditors } = usePreferredEditor({
    serverId,
    projectId,
    workspacePath: cwd,
  });
  const { targets: desktopOpenTargets, isAvailable: isDesktopOpenAvailable } =
    useDesktopOpenTargets({
      isLocalExecution: isLocalDaemon,
      workspacePath: cwd,
    });

  const resolvedFile = useMemo(
    () =>
      activeFile ? resolveWorkspaceFilePaths({ path: activeFile.path, workspaceRoot: cwd }) : null,
    [activeFile, cwd],
  );
  const activeFileName = useMemo(
    () => resolvedFile?.absolutePath.split("/").findLast(Boolean) ?? null,
    [resolvedFile],
  );

  const canResolveWorkspace = isWeb && cwd.trim().length > 0 && isAbsolutePath(cwd);
  const shouldQueryCheckout = canResolveWorkspace && isConnected;

  const { status: checkoutStatus } = useCheckoutStatusQuery({
    serverId,
    cwd: shouldQueryCheckout ? cwd : "",
  });
  const { resolvedForge } = useCheckoutPrStatusQuery({
    serverId,
    cwd: shouldQueryCheckout ? cwd : "",
  });

  const targets = useMemo<OpenTarget[]>(
    () =>
      planWorkspaceOpenTargets({
        workspaceDirectory: cwd,
        activeFile,
        resolvedActiveFile: resolvedFile,
        desktopTargets: desktopOpenTargets,
        canUseDesktopBridge: isDesktopOpenAvailable,
        isLocalExecution: isLocalDaemon,
        checkoutStatus,
        forge: resolvedForge,
      }).map((target) => {
        if (target.source === "forge") {
          const presentation = getForgePresentation(target.forge);
          return {
            id: target.id,
            label: target.label,
            icon: renderForgeOpenTargetIcon(presentation.icon),
            onOpen: () => openExternalUrl(target.url),
          };
        }
        return {
          id: target.id,
          label: target.label,
          icon: (
            <ThemedEditorTargetIcon icon={target.icon} size={16} uniProps={mutedColorMapping} />
          ),
          onOpen: () => openDesktopTarget(target.openInput),
        };
      }),
    [
      activeFile,
      checkoutStatus,
      cwd,
      desktopOpenTargets,
      resolvedForge,
      isDesktopOpenAvailable,
      isLocalDaemon,
      resolvedFile,
    ],
  );

  const targetIds = useMemo(() => targets.map((target) => target.id), [targets]);
  const effectivePreferredEditorIds = useMemo(
    () => resolvePreferredEditorIds(targetIds, preferredEditorIds),
    [targetIds, preferredEditorIds],
  );
  const effectivePreferredEditorIdSet = useMemo(
    () => new Set(effectivePreferredEditorIds),
    [effectivePreferredEditorIds],
  );
  const selectedTargets = useMemo(
    () => targets.filter((target) => effectivePreferredEditorIdSet.has(target.id)),
    [targets, effectivePreferredEditorIdSet],
  );
  const primaryOption = selectedTargets[0] ?? targets[0] ?? null;

  const openMutation = useMutation({
    mutationFn: (target: OpenTarget) => Promise.resolve(target.onOpen()),
    onError: (error: unknown) => {
      toast.error(
        error instanceof Error ? error.message : t("workspace.git.openInEditor.failedOpen"),
      );
    },
  });

  const handleOpenTarget = useCallback(
    (target: OpenTarget) => {
      openMutation.mutate(target);
    },
    [openMutation],
  );

  const handleToggleTarget = useCallback(
    (target: OpenTarget) => {
      const nextEditorIds = togglePreferredEditorId({
        availableEditorIds: targetIds,
        storedEditorIds: preferredEditorIds,
        targetId: target.id,
      });
      void updatePreferredEditors(nextEditorIds).catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : t("common.errors.unableToSave"));
      });
    },
    [targetIds, preferredEditorIds, updatePreferredEditors, toast, t],
  );

  const handleOpenPrimary = useCallback(() => {
    if (primaryOption) {
      handleOpenTarget(primaryOption);
    }
  }, [handleOpenTarget, primaryOption]);

  const handleEnsureSelectedAndOpenTarget = useCallback(
    (target: OpenTarget) => {
      if (!effectivePreferredEditorIdSet.has(target.id)) {
        handleToggleTarget(target);
      }
      handleOpenTarget(target);
    },
    [effectivePreferredEditorIdSet, handleOpenTarget, handleToggleTarget],
  );

  const isAvailable = canResolveWorkspace && targets.length > 0 && preferredEditorIds !== undefined;

  return {
    t,
    isAvailable,
    activeFileName,
    targets,
    selectedTargets,
    effectivePreferredEditorIdSet,
    primaryOption,
    openMutation,
    handleOpenTarget,
    handleOpenPrimary,
    handleToggleTarget,
    handleEnsureSelectedAndOpenTarget,
  };
}

export interface WorkspaceOpenInEditorMenuPage {
  trigger: ReactElement | null;
  pages: MenuPageDefinition[];
}

/**
 * Web-only Open in editor targets as a row or submenu inside the workspace `⋯` menu when narrow
 * wide-touch top rows fold labelled accessories.
 */
export function useWorkspaceOpenInEditorMenuPage({
  serverId,
  cwd,
  projectId,
  activeFile,
}: {
  serverId: string;
  cwd: string | null;
  projectId: string | null;
  activeFile?: WorkspaceFileLocation | null;
}): WorkspaceOpenInEditorMenuPage {
  const {
    t,
    isAvailable,
    targets,
    effectivePreferredEditorIdSet,
    primaryOption,
    handleOpenPrimary,
    handleEnsureSelectedAndOpenTarget,
  } = useWorkspaceOpenInEditorModel({
    serverId,
    cwd: cwd ?? "",
    projectId,
    activeFile,
  });

  return useMemo(() => {
    if (!isAvailable || !primaryOption) {
      return { trigger: null, pages: [] };
    }
    if (targets.length === 1) {
      return {
        trigger: (
          <DropdownMenuItem
            testID="workspace-header-collapsed-open-in-editor"
            leading={primaryOption.icon}
            onSelect={handleOpenPrimary}
          >
            {t("workspace.git.openInEditor.openIn", { target: primaryOption.label })}
          </DropdownMenuItem>
        ),
        pages: [],
      };
    }
    const label = t("workspace.git.openInEditor.open");
    return {
      trigger: (
        <DropdownMenuSubTrigger
          id={OPEN_IN_EDITOR_PAGE_ID}
          testID="workspace-header-collapsed-open-in-editor"
          leading={primaryOption.icon}
        >
          {label}
        </DropdownMenuSubTrigger>
      ),
      pages: [
        {
          id: OPEN_IN_EDITOR_PAGE_ID,
          title: t("workspace.git.openInEditor.chooseEditor"),
          scrollable: true,
          content: targets.map((target) => (
            <CollapsedOpenTargetMenuItem
              key={target.id}
              target={target}
              isSelected={effectivePreferredEditorIdSet.has(target.id)}
              onSelect={handleEnsureSelectedAndOpenTarget}
            />
          )),
        },
      ],
    };
  }, [
    effectivePreferredEditorIdSet,
    handleEnsureSelectedAndOpenTarget,
    handleOpenPrimary,
    isAvailable,
    primaryOption,
    t,
    targets,
  ]);
}

export function WorkspaceOpenInEditorButton({
  serverId,
  cwd,
  projectId,
  activeFile,
  hideLabels,
}: WorkspaceOpenInEditorButtonProps) {
  const {
    t,
    isAvailable,
    activeFileName,
    targets,
    selectedTargets,
    effectivePreferredEditorIdSet,
    openMutation,
    handleOpenTarget,
    handleToggleTarget,
  } = useWorkspaceOpenInEditorModel({
    serverId,
    cwd,
    projectId,
    activeFile,
  });

  const isCompact = useIsCompactFormFactor();
  const visibleTargets = useMemo(
    () => (isCompact ? selectedTargets.slice(0, 1) : selectedTargets),
    [isCompact, selectedTargets],
  );
  const hasVisibleTargets = visibleTargets.length > 0;
  const showMenu = targets.length > 1 || !hasVisibleTargets;
  const pendingTargetId = openMutation.isPending ? (openMutation.variables?.id ?? null) : null;
  const openLabel = t("workspace.git.openInEditor.open");

  const caretTriggerStyle = useCallback(
    ({ hovered, pressed, open }: { hovered: boolean; pressed: boolean; open: boolean }) => [
      hasVisibleTargets ? styles.splitButtonCaret : styles.splitButtonEmptyTrigger,
      (hovered || pressed || open) && styles.splitButtonCaretHovered,
    ],
    [hasVisibleTargets],
  );

  if (!isAvailable) {
    return null;
  }

  return (
    <View style={styles.row}>
      <View style={styles.splitButton}>
        {visibleTargets.map((target, index) => {
          const accessibilityLabel = activeFileName
            ? t("workspace.git.openInEditor.openFileIn", {
                fileName: activeFileName,
                target: target.label,
              })
            : t("workspace.git.openInEditor.openIn", {
                target: target.label,
              });
          return (
            <OpenTargetActionButton
              key={target.id}
              target={target}
              accessibilityLabel={accessibilityLabel}
              openLabel={openLabel}
              testID={
                index === 0
                  ? "workspace-open-in-editor-primary"
                  : `workspace-open-in-editor-target-${target.id}`
              }
              iconOnly={Boolean(hideLabels) || visibleTargets.length > 1}
              isCompact={isCompact}
              showDivider={index > 0}
              isSpinning={pendingTargetId === target.id}
              disabled={openMutation.isPending}
              onOpen={handleOpenTarget}
            />
          );
        })}
        {showMenu ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              testID="workspace-open-in-editor-caret"
              style={caretTriggerStyle}
              accessibilityRole="button"
              accessibilityLabel={t("workspace.git.openInEditor.chooseEditor")}
            >
              {hasVisibleTargets ? (
                <ThemedChevronDown size={16} uniProps={extraMutedIconColorMapping} />
              ) : (
                <View style={styles.emptyTriggerContent}>
                  <ThemedExternalLink size={14} uniProps={mutedColorMapping} />
                  <ThemedChevronDown size={16} uniProps={extraMutedIconColorMapping} />
                </View>
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              minWidth={148}
              maxWidth={176}
              testID="workspace-open-in-editor-menu"
            >
              {targets.map((target) => (
                <OpenTargetMenuItem
                  key={target.id}
                  target={target}
                  isSelected={effectivePreferredEditorIdSet.has(target.id)}
                  onToggle={handleToggleTarget}
                />
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  splitButton: {
    height: HEADER_CONTROL_HEIGHT,
    flexDirection: "row",
    alignItems: "stretch",
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    overflow: "hidden",
  },
  splitButtonPrimary: {
    justifyContent: "center",
    position: "relative",
  },
  splitButtonPrimaryCompact: {
    paddingHorizontal: theme.spacing[3],
  },
  splitButtonPrimaryWide: {
    paddingHorizontal: theme.spacing[2],
  },
  splitButtonPrimaryIconOnly: {
    width: HEADER_CONTROL_HEIGHT,
    paddingHorizontal: 0,
    justifyContent: "center",
    position: "relative",
  },
  splitButtonDivider: {
    borderLeftWidth: theme.borderWidth[1],
    borderLeftColor: theme.colors.borderAccent,
  },
  splitButtonPrimaryHovered: {
    backgroundColor: theme.colors.surface2,
  },
  splitButtonPrimaryDisabled: {
    opacity: 0.6,
  },
  splitButtonText: {
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.5,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.normal,
  },
  splitButtonContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    minHeight: theme.fontSize.base * 1.5,
  },
  splitButtonSpinnerOnly: {
    transform: [{ scale: 0.8 }],
  },
  splitButtonCaret: {
    width: HEADER_CONTROL_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
    borderLeftWidth: theme.borderWidth[1],
    borderLeftColor: theme.colors.borderAccent,
  },
  splitButtonEmptyTrigger: {
    paddingHorizontal: theme.spacing[2],
    alignItems: "center",
    justifyContent: "center",
  },
  emptyTriggerContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[1],
  },
  splitButtonCaretHovered: {
    backgroundColor: theme.colors.surface2,
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.popoverForeground,
  },
}));
