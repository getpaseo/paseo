import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { memo, type ReactElement, useCallback, useMemo, useState } from "react";
import { Text, View, type GestureResponderEvent, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { WorkspaceFileDraggable } from "@/attachments/workspace-file-dnd";
import { DiffStat } from "@/components/diff-stat";
import { FileActionsContextMenuContent } from "@/components/file-actions-menu";
import { FileChangeIcon } from "@/components/file-change-icon";
import { MaterialFileIcon } from "@/components/material-file-icon";
import {
  TreeIndentGuides,
  treeRowPaddingLeft,
  workspaceTreeRowStyles,
  WORKSPACE_PANE_TRAILING_GLYPH_RAIL,
  WORKSPACE_FILE_ROW_VERTICAL_PADDING,
  WORKSPACE_TREE_ICON_LABEL_GAP,
  WORKSPACE_TREE_ICON_SIZE,
} from "@/components/tree-primitives";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { WorkingDiffWorkspaceFileDragScope } from "@/git/diff-document";
import { useFileHeaderInteraction } from "@/git/file-header-interaction";
import {
  diffFileChangeKind,
  diffFileOldPathLabel,
  directorySuffix,
  fileNameForPath,
  formatDiffCount,
} from "@/git/file-header-presentation";
import type { DiffFileHeader } from "@/git/diff-snapshot";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

export interface FileHeaderProps {
  file: DiffFileHeader;
  workspaceFileDragScope?: WorkingDiffWorkspaceFileDragScope;
  bodyVisible: boolean;
  showsBodyState?: boolean;
  isSelected?: boolean;
  depth?: number;
  showDir?: boolean;
  interactive?: boolean;
  onActivate?: (path: string) => void;
  onSelect?: (path: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenToSide?: (path: string) => void;
  onAddToChat?: (path: string) => void;
  onCopyPath?: (path: string) => void;
  onCopyRelativePath?: (path: string) => void;
  onReveal?: (path: string) => void;
  revealTargetName?: string;
  onDownload?: (path: string) => void;
  onDuplicate?: (path: string) => void;
  onRevert?: (path: string, oldPath?: string) => void;
  onHeaderHeightChange?: (path: string, height: number) => void;
  testID?: string;
  canvasRendered?: boolean;
  onActiveChange?: (active: boolean) => void;
}

function fileHeaderAccessibilityState(input: {
  showsBodyState: boolean;
  bodyVisible: boolean;
  isSelected: boolean;
}) {
  return {
    ...(input.showsBodyState ? { expanded: input.bodyVisible } : {}),
    selected: input.isSelected,
  };
}

function expandedAriaValue(showsBodyState: boolean, bodyVisible: boolean): boolean | undefined {
  return showsBodyState ? bodyVisible : undefined;
}

function fileHeaderAccessibilityLabel(canvasRendered: boolean, file: DiffFileHeader) {
  if (!canvasRendered) return undefined;
  return `${file.path}, +${formatDiffCount(file.additions)}, -${formatDiffCount(file.deletions)}`;
}

function useFileHeaderHover(enabled: boolean, onActiveChange?: (active: boolean) => void) {
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => {
    if (!enabled) return;
    setIsHovered(true);
    onActiveChange?.(true);
  }, [enabled, onActiveChange]);
  const handlePointerLeave = useCallback(() => {
    setIsHovered(false);
    onActiveChange?.(false);
  }, [onActiveChange]);
  return { isHovered, handlePointerEnter, handlePointerLeave };
}

// Press feedback is the pressable's `highlightStyle`, so it is not part of the active fill.
function fileHeaderIsActive(input: {
  isHovered: boolean;
  showsBodyState: boolean;
  isSelected: boolean;
}): boolean {
  return input.isHovered || (!input.showsBodyState && input.isSelected);
}

function fileHeaderInteractionStyle(input: {
  isHovered: boolean;
  showsBodyState: boolean;
  isSelected: boolean;
  hoverStyle: ViewStyle;
}) {
  if (!fileHeaderIsActive(input)) return null;
  return input.showsBodyState ? styles.documentActive : input.hoverStyle;
}

function fileHeaderPressFeedbackStyle(
  showsBodyState: boolean,
  canvasRendered: boolean,
  hoverStyle: ViewStyle,
) {
  if (canvasRendered) return undefined;
  return showsBodyState ? styles.documentPressFeedback : hoverStyle;
}

function fileHeaderContainerStyle(showsBodyState: boolean) {
  if (!showsBodyState) return null;
  return styles.documentContainer;
}

function fileHeaderNameStyle(showsBodyState: boolean, isHovered: boolean) {
  if (showsBodyState) return styles.name;
  return [
    styles.name,
    workspaceTreeRowStyles.name,
    isHovered ? workspaceTreeRowStyles.nameHovered : null,
  ];
}

function fileChange(file: DiffFileHeader): "added" | "deleted" | "renamed" | "modified" {
  return diffFileChangeKind(file);
}

function FileHeaderSecondary({
  oldPathLabel,
  path,
  showDir,
  testID,
}: {
  oldPathLabel: string | null;
  path: string;
  showDir: boolean;
  testID?: string;
}) {
  if (oldPathLabel) {
    return (
      <Text
        style={styles.oldPath}
        numberOfLines={1}
        testID={testID ? `${testID}-old-path` : undefined}
      >
        {oldPathLabel}
      </Text>
    );
  }
  if (showDir) {
    return (
      <Text style={styles.directory} numberOfLines={1}>
        {directorySuffix(path)}
      </Text>
    );
  }
  return <View style={styles.directorySpacer} />;
}

function FileHeaderMenu({
  file,
  onOpenFile,
  onOpenToSide,
  onAddToChat,
  onCopyPath,
  onCopyRelativePath,
  onReveal,
  revealTargetName,
  onDownload,
  onDuplicate,
  onRevert,
  testID,
}: FileHeaderProps) {
  const openFile = useCallback(() => onOpenFile?.(file.path), [file.path, onOpenFile]);
  const openToSide = useCallback(() => onOpenToSide?.(file.path), [file.path, onOpenToSide]);
  const addToChat = useCallback(() => onAddToChat?.(file.path), [file.path, onAddToChat]);
  const copyPath = useCallback(() => onCopyPath?.(file.path), [file.path, onCopyPath]);
  const copyRelativePath = useCallback(
    () => onCopyRelativePath?.(file.path),
    [file.path, onCopyRelativePath],
  );
  const reveal = useCallback(() => onReveal?.(file.path), [file.path, onReveal]);
  const download = useCallback(() => onDownload?.(file.path), [file.path, onDownload]);
  const duplicate = useCallback(() => onDuplicate?.(file.path), [file.path, onDuplicate]);
  const revert = useCallback(
    () => onRevert?.(file.path, file.oldPath),
    [file.oldPath, file.path, onRevert],
  );
  return (
    <FileActionsContextMenuContent
      fileKind="file"
      fileExists={!file.isDeleted}
      onOpenFile={onOpenFile ? openFile : undefined}
      onOpenToSide={onOpenToSide ? openToSide : undefined}
      onCopyPath={onCopyPath ? copyPath : undefined}
      onCopyRelativePath={onCopyRelativePath ? copyRelativePath : undefined}
      onReveal={onReveal ? reveal : undefined}
      revealTargetName={revealTargetName}
      onDownload={onDownload ? download : undefined}
      onAddToChat={onAddToChat ? addToChat : undefined}
      onDuplicate={!file.isDeleted && onDuplicate ? duplicate : undefined}
      onRevert={onRevert ? revert : undefined}
      testIDPrefix={testID}
    />
  );
}

function FileHeaderBody({
  file,
  fileName,
  showDir,
  showsBodyState,
  isHovered,
  testID,
}: {
  file: DiffFileHeader;
  fileName: string;
  showDir: boolean;
  showsBodyState: boolean;
  isHovered: boolean;
  testID?: string;
}) {
  const oldPathLabel = diffFileOldPathLabel(file);
  const nameStyle = fileHeaderNameStyle(showsBodyState, isHovered);
  return (
    <>
      <View style={showDir ? styles.left : [styles.left, styles.leftTree]}>
        {showDir ? null : (
          <View style={styles.icon}>
            <MaterialFileIcon fileName={fileName} size={WORKSPACE_TREE_ICON_SIZE} />
          </View>
        )}
        <Text style={nameStyle} numberOfLines={1} testID={testID ? `${testID}-name` : undefined}>
          {fileName}
        </Text>
        <FileHeaderSecondary
          oldPathLabel={oldPathLabel}
          path={file.path}
          showDir={showDir}
          testID={testID}
        />
      </View>
      <View style={styles.right}>
        <DiffStat
          additions={file.additions}
          deletions={file.deletions}
          testID={testID ? `${testID}-stat` : undefined}
        />
        <FileChangeIcon change={fileChange(file)} />
      </View>
    </>
  );
}

function resolveWorkspaceFileDragInput(input: {
  file: DiffFileHeader;
  interactive: boolean;
  workspaceFileDragScope?: WorkingDiffWorkspaceFileDragScope;
}) {
  const { file, interactive, workspaceFileDragScope } = input;
  return {
    disabled: !interactive || workspaceFileDragScope === undefined || file.isDeleted,
    serverId: workspaceFileDragScope?.serverId,
    workspaceId: workspaceFileDragScope?.workspaceId ?? null,
    path: workspaceFileDragScope?.resolvePath(file.path) ?? "",
  };
}

export const FileHeader = memo(function FileHeader({
  file,
  workspaceFileDragScope,
  bodyVisible,
  showsBodyState = true,
  isSelected = false,
  depth = 0,
  showDir = true,
  interactive = true,
  onActivate,
  onSelect,
  onHeaderHeightChange,
  testID,
  canvasRendered = false,
  onActiveChange,
  ...actions
}: FileHeaderProps) {
  const hover = useFileHeaderHover(interactive, onActiveChange);
  const surfaceStyles = useSidebarSurfaceStyles();
  const dragInput = resolveWorkspaceFileDragInput({ file, interactive, workspaceFileDragScope });
  const interaction = useFileHeaderInteraction({
    path: file.path,
    enabled: interactive,
    onSelect,
    onActivate,
    onLayout: useCallback(
      (height: number) => onHeaderHeightChange?.(file.path, height),
      [file.path, onHeaderHeightChange],
    ),
  });
  const pressableStyle = useMemo(
    () => [
      styles.header,
      !showsBodyState && workspaceTreeRowStyles.row,
      showsBodyState && styles.documentHeader,
      depth > 0
        ? inlineUnistylesStyle({
            paddingLeft: treeRowPaddingLeft(depth),
          })
        : null,
      fileHeaderInteractionStyle({
        isHovered: hover.isHovered,
        showsBodyState,
        isSelected,
        hoverStyle: surfaceStyles.hover,
      }),
    ],
    [depth, hover.isHovered, isSelected, showsBodyState, surfaceStyles.hover],
  );
  const canvasPressableStyle = useMemo(
    () => [pressableStyle, canvasRendered && styles.canvasInteraction],
    [canvasRendered, pressableStyle],
  );
  const accessibilityState = useMemo(
    () => fileHeaderAccessibilityState({ showsBodyState, bodyVisible, isSelected }),
    [bodyVisible, isSelected, showsBodyState],
  );
  const fileName = fileNameForPath(file.path);
  const contentStyle = canvasRendered
    ? styles.canvasInteractionContent
    : [styles.content, showsBodyState && styles.documentContent];
  const contentTestID = !canvasRendered && testID ? `${testID}-header-content` : undefined;
  const renderedContent = (
    <WorkspaceFileDraggable
      disabled={dragInput.disabled}
      serverId={dragInput.serverId}
      workspaceId={dragInput.workspaceId}
      path={dragInput.path}
      style={contentStyle}
      testID={contentTestID}
    >
      {canvasRendered ? null : (
        <FileHeaderBody
          file={file}
          fileName={fileName}
          showDir={showDir}
          showsBodyState={showsBodyState}
          isHovered={hover.isHovered}
          testID={testID}
        />
      )}
    </WorkspaceFileDraggable>
  );
  const accessibilityLabel = fileHeaderAccessibilityLabel(canvasRendered, file);
  const handlePressIn = useCallback(
    (_event: GestureResponderEvent) => {
      onActiveChange?.(true);
      interaction.onPressIn();
    },
    [interaction, onActiveChange],
  );
  const handlePressOut = useCallback(
    (_event: GestureResponderEvent) => {
      onActiveChange?.(false);
    },
    [onActiveChange],
  );
  let trigger: ReactElement;
  if (interactive) {
    trigger = (
      <ContextMenuTrigger
        testID={testID ? `${testID}-toggle` : undefined}
        style={canvasPressableStyle}
        highlightStyle={fileHeaderPressFeedbackStyle(
          showsBodyState,
          canvasRendered,
          surfaceStyles.hover,
        )}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
        onLongPress={interaction.onLongPress}
        onContextMenu={interaction.select}
        onPress={interaction.activate}
        accessibilityState={accessibilityState}
        accessibilityLabel={accessibilityLabel}
        aria-expanded={expandedAriaValue(showsBodyState, bodyVisible)}
        aria-selected={isSelected}
      >
        <TreeIndentGuides depth={depth} />
        {renderedContent}
      </ContextMenuTrigger>
    );
  } else {
    trigger = (
      <View
        style={[pressableStyle, canvasRendered && styles.canvasInteraction]}
        accessibilityLabel={accessibilityLabel}
      >
        <TreeIndentGuides depth={depth} />
        {renderedContent}
      </View>
    );
  }
  return (
    <View
      style={[
        styles.container,
        fileHeaderContainerStyle(showsBodyState),
        canvasRendered && styles.canvasInteraction,
      ]}
      onLayout={interaction.onLayout}
      onPointerEnter={hover.handlePointerEnter}
      onPointerLeave={hover.handlePointerLeave}
      testID={testID}
      accessibilityLabel={accessibilityLabel}
    >
      <ContextMenu>
        <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>{trigger}</TooltipTrigger>
          <TooltipContent side="bottom" align="start" offset={6} maxWidth={520}>
            <Text style={styles.tooltip}>{file.path}</Text>
          </TooltipContent>
        </Tooltip>
        {interactive ? (
          <FileHeaderMenu file={file} testID={testID} {...actions} bodyVisible={bodyVisible} />
        ) : null}
      </ContextMenu>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  container: { width: "100%", overflow: "hidden", userSelect: "none" },
  documentContainer: {
    height: 30,
    backgroundColor: theme.colors.surface0,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.borderAccent,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: theme.spacing[3],
    paddingRight: WORKSPACE_PANE_TRAILING_GLYPH_RAIL,
    paddingVertical: WORKSPACE_FILE_ROW_VERTICAL_PADDING,
    gap: theme.spacing[1],
    minWidth: 0,
    zIndex: 2,
    userSelect: "none",
  },
  documentHeader: {
    elevation: 2,
    height: 28,
    paddingLeft: 0,
    paddingRight: 0,
    paddingVertical: 0,
  },
  content: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    userSelect: "none",
  },
  documentContent: {
    height: 28,
    paddingLeft: theme.spacing[3],
    paddingRight: WORKSPACE_PANE_TRAILING_GLYPH_RAIL,
  },
  documentActive: { backgroundColor: theme.colors.surfaceHover },
  documentPressFeedback: { backgroundColor: theme.colors.surfaceSelected },
  canvasInteraction: {
    backgroundColor: "transparent",
    borderColor: "transparent",
    elevation: 0,
    shadowOpacity: 0,
  },
  canvasInteractionContent: { flex: 1, minWidth: 0, alignSelf: "stretch" },
  left: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flex: 1,
    minWidth: 0,
    userSelect: "none",
  },
  leftTree: { gap: WORKSPACE_TREE_ICON_LABEL_GAP },
  right: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
    userSelect: "none",
  },
  icon: {
    width: WORKSPACE_TREE_ICON_SIZE,
    height: WORKSPACE_TREE_ICON_SIZE,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  name: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foreground,
    flexShrink: 1,
    minWidth: 0,
    userSelect: "none",
  },
  directory: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    flex: 1,
    minWidth: 0,
    userSelect: "none",
  },
  oldPath: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    flex: 1,
    minWidth: 0,
    userSelect: "none",
  },
  directorySpacer: { flex: 1, minWidth: 0 },
  tooltip: { color: theme.colors.popoverForeground, fontSize: theme.fontSize.base },
}));
