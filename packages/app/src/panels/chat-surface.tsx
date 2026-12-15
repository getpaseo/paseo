import { Fragment, useLayoutEffect, useRef, type ReactNode } from "react";
import { StyleSheet } from "react-native-unistyles";
import type { ComposerEditingSession } from "@/composer/editing-session";
import { ChatColumnRailSurface } from "@/chat-rail";
import { ComposerDock } from "@/composer/dock";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import { OverlayDismissalScope } from "@/components/ui/overlay-dismissal";

// A draft and its first agent share a timeline. All other retargets,
// including a reused tab id in another workspace, start a new list.
export function useChatTimelineKey({
  serverId,
  workspaceId,
  tabId,
  agentId,
  draftId,
}: {
  serverId: string;
  workspaceId: string;
  tabId: string;
  agentId: string;
  draftId?: string;
}) {
  const tab = JSON.stringify([serverId, workspaceId, tabId]);
  const target = draftId === undefined ? "agent:" + agentId : "draft:" + draftId;
  const previous = useRef<{ tab: string; target: string; draft: boolean; key: number } | null>(
    null,
  );
  const last = previous.current;
  const key =
    last?.tab === tab && (last.target === target || (last.draft && draftId === undefined))
      ? last.key
      : (last?.key ?? 0) + 1;
  useLayoutEffect(() => {
    previous.current = { tab, target, draft: draftId !== undefined, key };
  }, [tab, target, draftId, key]);
  return key;
}

export function ChatSurface({
  editingSession,
  serverId,
  children: [history, composer, overlay],
  timelineKey,
  disabled,
  fullscreen,
}: {
  serverId: string;
  editingSession: ComposerEditingSession;
  timelineKey: number;
  children: [ReactNode, ReactNode, ReactNode];
  disabled: boolean;
  fullscreen: boolean;
}) {
  // The tracks above the composer open their pages from outside it, so focusing the composer
  // closes everything the chat opened.
  return (
    <OverlayDismissalScope>
      <ChatColumnRailSurface serverId={serverId}>
        <FileDropZone style={styles.surface} disabled={disabled}>
          <ComposerDock editingSession={editingSession} fullscreen={fullscreen}>
            <Fragment key={timelineKey}>{history}</Fragment>
            {composer}
            <Fragment key={timelineKey}>{overlay}</Fragment>
          </ComposerDock>
        </FileDropZone>
      </ChatColumnRailSurface>
    </OverlayDismissalScope>
  );
}

const styles = StyleSheet.create((theme) => ({
  surface: { flex: 1, backgroundColor: theme.colors.surface0 },
}));
