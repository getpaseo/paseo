import { useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { usePaneFindShortcut } from "@/pane-find";
import { StreamTopCoverProvider } from "@/agent-stream/top-overlay";
import {
  ChatFindPendingJumpProvider,
  ChatFindSelectionProvider,
  useChatFindHasPendingJumpTarget,
  useChatFindSelectedMessageId,
} from "./selection";
import { ChatFindSurfaces, MessageFindSurfaces } from "./surface";
import { createSurfaceViewport } from "./surface-viewport";
import { useChatFind } from "./use-chat-find";
import type { ChatFindProps, ChatFindExpansionProps } from "./types";

export { ChatFindRow } from "./surface";
export {
  ChatFindPendingJumpProvider,
  ChatFindSelectionProvider,
  useChatFindHasPendingJumpTarget,
  useChatFindSelectedMessageId,
};

export function ChatFindExpansion({ messageId, children }: ChatFindExpansionProps) {
  return children(useChatFindSelectedMessageId() === messageId);
}

export function ChatFind({
  agentId,
  serverId,
  epoch,
  rewindSeq,
  items,
  viewportRef,
  revealLoadedMessage,
  visibleMessageIds,
  children,
}: ChatFindProps) {
  const bindings = useRef({ viewportRef, revealLoadedMessage, visibleMessageIds });
  bindings.current = { viewportRef, revealLoadedMessage, visibleMessageIds };
  const [surfaces] = useState(() => new MessageFindSurfaces());
  const viewport = useMemo(
    () =>
      createSurfaceViewport({
        getBindings: () => bindings.current,
        surfaces,
        nextFrame: (callback) => {
          requestAnimationFrame(callback);
        },
        now: () => performance.now(),
      }),
    [surfaces],
  );
  const { canOpen, open, selectedItemId, hasPendingJumpTarget, coverHeight, bar } = useChatFind(
    { agentId, serverId, epoch, rewindSeq, items, viewportRef },
    viewport,
  );
  usePaneFindShortcut({ active: canOpen, onShortcut: open });
  return (
    <View style={styles.root}>
      <StreamTopCoverProvider value={coverHeight}>
        <ChatFindSurfaces.Provider value={surfaces}>
          <ChatFindSelectionProvider value={selectedItemId}>
            <ChatFindPendingJumpProvider value={hasPendingJumpTarget}>
              {children}
            </ChatFindPendingJumpProvider>
          </ChatFindSelectionProvider>
        </ChatFindSurfaces.Provider>
      </StreamTopCoverProvider>
      {bar}
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  root: { flex: 1, minHeight: 0, position: "relative" },
}));
