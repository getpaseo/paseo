import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DropOverlayBackdrop } from "@/components/file-drop/file-drop-backdrop";
import { MaterialFileIcon } from "@/components/material-file-icon";
import { WORKSPACE_TREE_ICON_SIZE } from "@/components/tree-primitives";
import { useIsCompactFormFactor } from "@/constants/layout";
import { Draggable, DropZone, type DragPayload, type DropContext } from "@/dnd";
import type { WorkspaceFileComposerAttachment, WorkspaceFileSelection } from "./types";
import { resolveWorkspaceFileDrop, type WorkspaceFileDragPayload } from "./workspace-file-drag";

const WHOLE_FILE_SELECTION: WorkspaceFileSelection = { kind: "whole_file" };

function fileBasename(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, "");
  const slashIndex = trimmed.lastIndexOf("/");
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}

function WorkspaceFileDragPreview({ payload }: { payload: WorkspaceFileDragPayload }) {
  const fileName = fileBasename(payload.path);
  return (
    <View testID="workspace-file-drag-preview" style={styles.previewChip}>
      <View style={styles.previewIcon}>
        <MaterialFileIcon fileName={fileName} size={WORKSPACE_TREE_ICON_SIZE} />
      </View>
      <Text numberOfLines={1} style={styles.previewLabel}>
        {fileName}
      </Text>
    </View>
  );
}

function renderWorkspaceFileDragPreview(payload: WorkspaceFileDragPayload): ReactElement {
  return <WorkspaceFileDragPreview payload={payload} />;
}

export interface WorkspaceFileDraggableProps {
  enabled?: boolean;
  disabled?: boolean;
  serverId?: string;
  workspaceId: string | null | undefined;
  path: string;
  selection?: WorkspaceFileSelection;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  children?: ReactNode;
}

/**
 * Makes a workspace file row or header draggable onto any accepting `@/dnd` workspace-file
 * target across multi-pane layouts. Stays inert on single-pane compact layouts and whenever
 * file identity is missing or dragging is disabled.
 */
export function WorkspaceFileDraggable({
  enabled = true,
  disabled = false,
  serverId,
  workspaceId,
  path,
  selection = WHOLE_FILE_SELECTION,
  style,
  testID,
  children,
}: WorkspaceFileDraggableProps): ReactElement {
  const isCompact = useIsCompactFormFactor();
  const dragId = useId();
  const normalizedPath = path.trim();
  const canDrag =
    !isCompact &&
    enabled &&
    !disabled &&
    Boolean(serverId) &&
    Boolean(workspaceId) &&
    normalizedPath.length > 0;

  const payload = useMemo<WorkspaceFileDragPayload | null>(
    () =>
      canDrag && serverId && workspaceId
        ? {
            kind: "workspace-file",
            serverId,
            workspaceId,
            path: normalizedPath,
            selection,
          }
        : null,
    [canDrag, normalizedPath, selection, serverId, workspaceId],
  );

  if (!payload) {
    return (
      <View style={style} testID={testID}>
        {children}
      </View>
    );
  }

  return (
    <Draggable
      id={dragId}
      payload={payload}
      renderPreview={renderWorkspaceFileDragPreview}
      style={style}
      testID={testID}
    >
      {children}
    </Draggable>
  );
}

interface WorkspaceFileDropSink {
  serverId: string;
  workspaceId: string;
  onDrop: (attachment: WorkspaceFileComposerAttachment) => void;
}

type RegisterWorkspaceFileDropSink = (sink: WorkspaceFileDropSink) => () => void;

const WorkspaceFileDropContext = createContext<RegisterWorkspaceFileDropSink | null>(null);

export interface WorkspaceFileDropZoneProps {
  children: ReactNode;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Defines an in-app `@/dnd` drop area for workspace files (Explorer rows and Diff headers).
 * Decoupled from the composer via `useWorkspaceFileDrop` so the drop target and its overlay
 * cover the entire chat pane, mirroring `FileDropZone` without mixing OS and in-app drags.
 */
export function WorkspaceFileDropZone({
  children,
  disabled = false,
  style,
  testID,
}: WorkspaceFileDropZoneProps): ReactElement {
  const dropId = useId();
  const [sink, setSink] = useState<WorkspaceFileDropSink | null>(null);

  const registerSink = useCallback<RegisterWorkspaceFileDropSink>((nextSink) => {
    setSink(nextSink);
    return () => {
      setSink((current) => (current === nextSink ? null : current));
    };
  }, []);

  const accepts = useCallback(
    (payload: DragPayload): payload is WorkspaceFileDragPayload =>
      sink !== null &&
      payload.kind === "workspace-file" &&
      resolveWorkspaceFileDrop({
        payload,
        serverId: sink.serverId,
        workspaceId: sink.workspaceId,
      }) !== null,
    [sink],
  );

  const handleDrop = useCallback(
    (ctx: DropContext<WorkspaceFileDragPayload>) => {
      if (!sink) return;
      const attachment = resolveWorkspaceFileDrop({
        payload: ctx.payload,
        serverId: sink.serverId,
        workspaceId: sink.workspaceId,
      });
      if (attachment) {
        sink.onDrop(attachment);
      }
    },
    [sink],
  );

  const zoneStyle = useMemo(() => [styles.zone, style], [style]);

  return (
    <WorkspaceFileDropContext.Provider value={registerSink}>
      <DropZone
        id={dropId}
        accepts={accepts}
        disabled={disabled || sink === null}
        onDrop={handleDrop}
        style={zoneStyle}
        testID={testID}
      >
        {({ isOver, canDrop }) => (
          <>
            {children}
            <DropOverlayBackdrop
              active={isOver}
              ready={canDrop}
              testID="workspace-file-drop-backdrop"
            />
          </>
        )}
      </DropZone>
    </WorkspaceFileDropContext.Provider>
  );
}

export interface UseWorkspaceFileDropOptions {
  serverId: string;
  workspaceId: string | null | undefined;
  onDrop: (attachment: WorkspaceFileComposerAttachment) => void;
  disabled?: boolean;
}

/**
 * Registers the active composer as the consumer of an enclosing `WorkspaceFileDropZone`.
 * No-ops when rendered outside a `WorkspaceFileDropZone` or when `disabled` / workspace-less.
 */
export function useWorkspaceFileDrop({
  serverId,
  workspaceId,
  onDrop,
  disabled = false,
}: UseWorkspaceFileDropOptions): void {
  const register = useContext(WorkspaceFileDropContext);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => {
    if (!register || disabled || !serverId || !workspaceId) return;
    return register({
      serverId,
      workspaceId,
      onDrop: (attachment) => onDropRef.current(attachment),
    });
  }, [disabled, register, serverId, workspaceId]);
}

const styles = StyleSheet.create((theme) => ({
  zone: {
    position: "relative",
  },
  previewChip: {
    marginLeft: 12,
    marginTop: 12,
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.borderAccent,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    maxWidth: 240,
  },
  previewIcon: {
    width: WORKSPACE_TREE_ICON_SIZE,
    height: WORKSPACE_TREE_ICON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  previewLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    flexShrink: 1,
  },
}));
