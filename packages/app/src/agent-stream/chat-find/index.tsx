import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { StyleSheet as RNStyleSheet, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import { useMessageJumpLanding } from "./landing";
import { ChatFindModel, type ChatFindOperations } from "./model";
import type { ChatFindExpansionProps, ChatFindProps, ChatFindRowHighlightProps } from "./types";

/** The chat's find model; rows read only whether their own message is the landed one. */
const LandedMessage = createContext<ChatFindModel | null>(null);
const REVEAL_TIMEOUT_MS = 5000;
const noSubscription = () => () => undefined;

type RevealBindings = Pick<
  ChatFindProps,
  "viewportRef" | "revealLoadedMessage" | "visibleMessageIds"
>;

/** Native caps no message and has no virtualizer to hold one, so nothing asks which is selected. */
export function useChatFindSelectedMessageId(): string | null {
  return null;
}

export function ChatFindExpansion({ children }: ChatFindExpansionProps) {
  return children(false);
}

/**
 * Tints the rows of the message a jump landed on, so the eye finds it after the scroll. Each row
 * subscribes to whether it is the landed message, so a landing re-renders only that message's
 * rows, and the tint is a sibling behind the row's content rather than a wrapper around it.
 */
export function ChatFindRowHighlight({ messageId, children }: ChatFindRowHighlightProps) {
  const model = useContext(LandedMessage);
  const marked = useSyncExternalStore(
    model?.subscribe ?? noSubscription,
    () => model?.getSnapshot().selectedItemId === messageId,
  );
  return (
    <>
      {marked ? (
        // A theme-reactive style on an Animated.View crashes on a theme change
        // (docs/mobile-testing.md), so the animated layer is static and the tint is inside it.
        <Animated.View
          pointerEvents="none"
          entering={FadeIn.duration(150)}
          exiting={FadeOut.duration(400)}
          style={RNStyleSheet.absoluteFill}
          testID="chat-find-landed-mark"
        >
          <View style={styles.markFill} />
        </Animated.View>
      ) : null}
      {children}
    </>
  );
}

/**
 * Lands on one rendered message: mounts it, then scrolls it to the top. Native renders no find
 * widget and no in-text marks, so one occurrence stands for the message.
 */
function revealOnNative(
  getBindings: () => RevealBindings,
  messageId: string,
  signal: AbortSignal,
): Promise<{ occurrence: number; count: number }> {
  return new Promise((resolve, reject) => {
    let frame = 0;
    const deadline = Date.now() + REVEAL_TIMEOUT_MS;
    const cleanup = () => {
      cancelAnimationFrame(frame);
      signal.removeEventListener("abort", cancelled);
    };
    function cancelled() {
      cleanup();
      reject(new Error("Search cancelled"));
    }
    const poll = () => {
      if (signal.aborted) {
        cancelled();
        return;
      }
      if (Date.now() >= deadline) {
        cleanup();
        reject(new Error("Could not reveal this message"));
        return;
      }
      const current = getBindings();
      if (!current.visibleMessageIds.has(messageId)) {
        current.revealLoadedMessage(messageId);
        frame = requestAnimationFrame(poll);
        return;
      }
      const scrollToMessage = current.viewportRef.current?.scrollToMessage;
      if (!scrollToMessage) {
        frame = requestAnimationFrame(poll);
        return;
      }
      scrollToMessage(messageId);
      cleanup();
      resolve({ occurrence: 0, count: 1 });
    };
    signal.addEventListener("abort", cancelled, { once: true });
    frame = requestAnimationFrame(poll);
  });
}

/**
 * Native has no find widget. It runs the chat find model only to land on a message another
 * surface found (a Command Center message result): the same search, window load, and message
 * resolution as web, so both platforms land on the same message. The landed message stays
 * marked briefly, then the model closes.
 */
export function ChatFind({
  agentId,
  serverId,
  epoch,
  rewindSeq,
  items,
  viewportRef,
  revealLoadedMessage,
  visibleMessageIds,
  onJumpError,
  children,
}: ChatFindProps) {
  const bindings = useRef<RevealBindings>({ viewportRef, revealLoadedMessage, visibleMessageIds });
  bindings.current = { viewportRef, revealLoadedMessage, visibleMessageIds };
  const active = useRetainedPanelActive();
  const model = useMemo(() => {
    const operations: ChatFindOperations = {
      search(query, cursor) {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) return Promise.reject(new Error("Host disconnected"));
        return client.searchAgentTimeline({ agentId, query, cursor });
      },
      load(targetEpoch, seq) {
        return getHostRuntimeStore().fetchAgentTimeline(
          serverId,
          agentId,
          planTimelinePromptJump({ epoch: targetEpoch, seq }),
        );
      },
      reveal: (messageId, _query, _occurrence, signal) =>
        revealOnNative(() => bindings.current, messageId, signal),
      clear() {},
    };
    return new ChatFindModel(operations);
  }, [agentId, serverId]);
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  useEffect(() => {
    model.updateHistory(epoch, items, rewindSeq);
  }, [model, epoch, items, rewindSeq]);
  useEffect(() => () => model.close(), [model]);
  useEffect(() => {
    if (!active) model.close();
  }, [active, model]);

  useMessageJumpLanding({ model, state, serverId, agentId, epoch, active, onJumpError });

  return <LandedMessage.Provider value={model}>{children}</LandedMessage.Provider>;
}

const styles = StyleSheet.create((theme) => ({
  markFill: {
    flex: 1,
    backgroundColor: theme.colors.statusWarningTint,
  },
}));
