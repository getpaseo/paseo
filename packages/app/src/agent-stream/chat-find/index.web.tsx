import { useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet } from "react-native-unistyles";
import { findShortcutPlatform, isFindShortcut } from "@/pane-find";
import { hasActiveOverlay } from "@/keyboard";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { StreamTopCoverProvider } from "@/agent-stream/top-overlay";
import {
  ChatFindPendingJumpProvider,
  ChatFindSelectionProvider,
  useChatFindHasPendingJumpTarget,
  useChatFindSelectedMessageId,
} from "./selection";
import { useChatFind } from "./use-chat-find";
import { createFindViewport } from "./viewport.web";
import type { ChatFindProps, ChatFindExpansionProps } from "./types";

export { ChatFindRow } from "./surface";

const ROOT_STYLE = {
  display: "flex",
  flex: 1,
  minHeight: 0,
  position: "relative",
  outline: "none",
} as const;
let nextHighlightId = 0;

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
  const root = useRef<HTMLDivElement>(null);
  const bindings = useRef({ viewportRef, revealLoadedMessage, visibleMessageIds });
  bindings.current = { viewportRef, revealLoadedMessage, visibleMessageIds };
  const [highlightName] = useState(() => `paseo-chat-find-${++nextHighlightId}`);
  const viewport = useMemo(
    () =>
      createFindViewport({
        getBindings: () => bindings.current,
        getRoot: () => root.current,
        highlightName,
      }),
    [highlightName],
  );
  const { canOpen, open, selectedItemId, hasPendingJumpTarget, coverHeight, bar } = useChatFind(
    { agentId, serverId, epoch, rewindSeq, items, viewportRef },
    viewport,
  );
  useEffect(() => {
    if (!canOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || hasActiveOverlay() || isImeComposingKeyboardEvent(event))
        return;
      if (isFindShortcut(event, findShortcutPlatform())) {
        event.preventDefault();
        open();
      }
    };
    // React Native TextInput stops bubbling key events, including from the composer.
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [canOpen, open]);
  return (
    <div ref={root} tabIndex={-1} style={ROOT_STYLE}>
      <style>{`::highlight(${highlightName}) { background-color: ${styles.highlight.backgroundColor}; color: ${styles.highlight.color}; }`}</style>
      <StreamTopCoverProvider value={coverHeight}>
        <ChatFindSelectionProvider value={selectedItemId}>
          <ChatFindPendingJumpProvider value={hasPendingJumpTarget}>
            {children}
          </ChatFindPendingJumpProvider>
        </ChatFindSelectionProvider>
      </StreamTopCoverProvider>
      {bar}
    </div>
  );
}
const styles = StyleSheet.create((theme) => ({
  highlight: { backgroundColor: theme.colors.statusWarning, color: theme.colors.surface0 },
}));
