import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { type ReactElement, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { useMutation } from "@tanstack/react-query";
import Check from "lucide-react-native/icons/check";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { EditorTargetIcon } from "@/components/icons/editor-target-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/contexts/toast-context";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { resolvePreferredEditorId, usePreferredEditor } from "@/hooks/use-preferred-editor";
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
import { type ClientForgeHostSnapshot, useClientForgeHost } from "@/git/client-forge-registry";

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
const ThemedCheckIcon = withUnistyles(Check);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function renderForgeOpenTargetIcon(
  icon: string,
  clientForgeHost: ClientForgeHostSnapshot,
): ReactElement {
  return (
    <ForgeBrandIcon iconKind={icon} size={16} uniProps={mutedColorMapping} host={clientForgeHost} />
  );
}

interface OpenTargetMenuItemProps {
  target: OpenTarget;
  isPreferred: boolean;
  onSelect: (target: OpenTarget) => void;
}

function OpenTargetMenuItem({ target, isPreferred, onSelect }: OpenTargetMenuItemProps) {
  const handleSelect = useCallback(() => onSelect(target), [onSelect, target]);
  const trailing = useMemo(
    () => (isPreferred ? <ThemedCheckIcon size={16} uniProps={mutedColorMapping} /> : undefined),
    [isPreferred],
  );
  return (
    <DropdownMenuItem
      testID={`workspace-open-in-editor-item-${target.id}`}
      leading={target.icon}
      trailing={trailing}
      onSelect={handleSelect}
    >
      {target.label}
    </DropdownMenuItem>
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
  const clientForgeHost = useClientForgeHost(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isLocalDaemon = useIsLocalDaemon(serverId);
  const { preferredEditorId, updatePreferredEditor } = usePreferredEditor({ serverId, projectId });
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
        clientForgeHost,
      }).map((target) => {
        if (target.source === "forge") {
          const presentation = getForgePresentation(target.forge, clientForgeHost);
          return {
            id: target.id,
            label: target.label,
            icon: renderForgeOpenTargetIcon(presentation.icon, clientForgeHost),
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
      clientForgeHost,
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
  const effectivePreferredEditorId = useMemo(
    () => resolvePreferredEditorId(targetIds, preferredEditorId),
    [targetIds, preferredEditorId],
  );
  const primaryOption = targets.find((target) => target.id === effectivePreferredEditorId) ?? null;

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

  const handleSelectTarget = useCallback(
    (target: OpenTarget) => {
      void updatePreferredEditor(target.id).catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : t("common.errors.unableToSave"));
      });
    },
    [updatePreferredEditor, toast, t],
  );

  const handleOpenPrimary = useCallback(() => {
    if (primaryOption) {
      handleOpenTarget(primaryOption);
    }
  }, [handleOpenTarget, primaryOption]);

  const handleSelectAndOpenTarget = useCallback(
    (target: OpenTarget) => {
      handleSelectTarget(target);
      handleOpenTarget(target);
    },
    [handleOpenTarget, handleSelectTarget],
  );

  const isAvailable = canResolveWorkspace && primaryOption !== null && targets.length > 0;

  return {
    t,
    isAvailable,
    activeFileName,
    targets,
    effectivePreferredEditorId,
    primaryOption,
    openMutation,
    handleOpenPrimary,
    handleSelectTarget,
    handleSelectAndOpenTarget,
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
    effectivePreferredEditorId,
    primaryOption,
    handleOpenPrimary,
    handleSelectAndOpenTarget,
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
            <OpenTargetMenuItem
              key={target.id}
              target={target}
              isPreferred={target.id === effectivePreferredEditorId}
              onSelect={handleSelectAndOpenTarget}
            />
          )),
        },
      ],
    };
  }, [
    effectivePreferredEditorId,
    handleOpenPrimary,
    handleSelectAndOpenTarget,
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
    effectivePreferredEditorId,
    primaryOption,
    openMutation,
    handleOpenPrimary,
    handleSelectTarget,
  } = useWorkspaceOpenInEditorModel({
    serverId,
    cwd,
    projectId,
    activeFile,
  });

  const isCompact = useIsCompactFormFactor();
  const primaryPressableStyle = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => [
      hideLabels ? styles.splitButtonPrimaryIconOnly : styles.splitButtonPrimary,
      !hideLabels && (isCompact ? styles.splitButtonPrimaryCompact : styles.splitButtonPrimaryWide),
      (Boolean(hovered) || pressed) && styles.splitButtonPrimaryHovered,
      openMutation.isPending && styles.splitButtonPrimaryDisabled,
    ],
    [hideLabels, isCompact, openMutation.isPending],
  );

  const caretTriggerStyle = useCallback(
    ({ hovered, pressed, open }: { hovered: boolean; pressed: boolean; open: boolean }) => [
      styles.splitButtonCaret,
      (hovered || pressed || open) && styles.splitButtonCaretHovered,
    ],
    [],
  );

  if (!isAvailable || !primaryOption) {
    return null;
  }

  return (
    <View style={styles.row}>
      <View style={styles.splitButton}>
        <Pressable
          testID="workspace-open-in-editor-primary"
          style={primaryPressableStyle}
          onPress={handleOpenPrimary}
          disabled={openMutation.isPending}
          accessibilityRole="button"
          accessibilityLabel={
            activeFileName
              ? t("workspace.git.openInEditor.openFileIn", {
                  fileName: activeFileName,
                  target: primaryOption.label,
                })
              : t("workspace.git.openInEditor.openIn", {
                  target: primaryOption.label,
                })
          }
        >
          {openMutation.isPending ? (
            <ThemedLoadingSpinner
              size="small"
              uniProps={foregroundColorMapping}
              style={styles.splitButtonSpinnerOnly}
            />
          ) : (
            <View style={styles.splitButtonContent}>
              {primaryOption.icon}
              {!hideLabels && (
                <Text style={styles.splitButtonText}>{t("workspace.git.openInEditor.open")}</Text>
              )}
            </View>
          )}
        </Pressable>
        {targets.length > 1 ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              testID="workspace-open-in-editor-caret"
              style={caretTriggerStyle}
              accessibilityRole="button"
              accessibilityLabel={t("workspace.git.openInEditor.chooseEditor")}
            >
              <ThemedChevronDown size={16} uniProps={extraMutedIconColorMapping} />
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
                  isPreferred={target.id === effectivePreferredEditorId}
                  onSelect={handleSelectTarget}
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
  splitButtonCaretHovered: {
    backgroundColor: theme.colors.surface2,
  },
}));
