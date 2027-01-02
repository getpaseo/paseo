import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { View, Text, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { PaneFind, type PaneFindHandle } from "@/pane-find";
import { Button } from "@/components/ui/button";
import { usePaneFocus } from "@/panels/pane-context";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import {
  ChatFindModel,
  resolveFindTarget,
  type ChatFindFailure,
  type ChatFindOperations,
} from "./model";
import type { ChatFindProps } from "./types";

const FAILURE_TEXT: Record<ChatFindFailure, string> = {
  connection: "paneFind.connectionFailure",
  historyChanged: "paneFind.historyChangedFailure",
  reveal: "paneFind.revealFailure",
};

/**
 * Chat find as every platform that has it runs it: the search over the host's timeline and the
 * widget floating over the chat. A platform supplies the viewport, which puts a match on screen,
 * and its own way of hearing the shortcut.
 */
export function useChatFind(
  {
    agentId,
    serverId,
    epoch,
    rewindSeq,
    items,
    viewportRef,
  }: Pick<ChatFindProps, "agentId" | "serverId" | "epoch" | "rewindSeq" | "items" | "viewportRef">,
  viewport: Pick<ChatFindOperations, "reveal" | "clear">,
): {
  /** Whether this pane is the one the find shortcut is meant for. */
  canOpen: boolean;
  open(): boolean;
  selectedItemId: string | null;
  hasPendingJumpTarget: boolean;
  /** How much of the top of the chat the widget covers. */
  coverHeight: number;
  bar: ReactNode;
} {
  const { t } = useTranslation();
  const widget = useRef<PaneFindHandle>(null);
  const { isInteractive } = usePaneFocus();
  const active = useRetainedPanelActive();
  const model = useMemo(
    () =>
      new ChatFindModel({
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
        ...viewport,
      }),
    [agentId, serverId, viewport],
  );
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  // The find bar floats over the timeline, which keeps its jumps and reading line clear of it.
  const [barHeight, setBarHeight] = useState(0);
  const measureBar = useCallback((event: LayoutChangeEvent) => {
    setBarHeight(event.nativeEvent.layout.height);
  }, []);
  const coverHeight = state.open ? styles.overlay.top + barHeight : 0;
  useEffect(() => {
    model.updateHistory(epoch, items, rewindSeq);
  }, [model, epoch, items, rewindSeq]);
  useEffect(() => () => model.close(), [model]);
  useEffect(() => {
    if (!active) model.close();
  }, [active, model]);
  const open = useCallback(() => {
    model.open();
    widget.current?.focus();
    return true;
  }, [model]);
  const close = useCallback(() => {
    model.close();
    viewportRef.current?.focus?.();
  }, [model, viewportRef]);
  let status = "";
  if (state.phase === "searching") status = t("paneFind.searching");
  else if (state.phase === "loading") status = t("paneFind.loading");
  else if (state.phase === "error") status = t("paneFind.failed");
  else if (state.query.trim())
    status = state.count
      ? t("paneFind.position", { current: state.occurrence + 1, total: state.count })
      : t("paneFind.noMatches");
  const bar = state.open ? (
    <View style={styles.overlay} onLayout={measureBar}>
      <PaneFind
        ref={widget}
        query={state.query}
        status={status}
        canNavigate={state.phase === "ready" && state.count > 0}
        onQueryChange={model.setQuery}
        onNext={model.next}
        onPrevious={model.previous}
        onClose={close}
      />
      {state.failure && (
        <View style={styles.error}>
          <Text style={styles.errorText}>{t(FAILURE_TEXT[state.failure])}</Text>
          <Button size="sm" variant="ghost" onPress={model.retry}>
            {t("paneFind.retry")}
          </Button>
        </View>
      )}
    </View>
  ) : null;
  const hasPendingJumpTarget =
    state.pendingJump !== null &&
    (epoch === null || state.pendingJump.epoch === epoch) &&
    resolveFindTarget(items, state.pendingJump, false) !== null;
  return {
    canOpen: active && isInteractive,
    open,
    selectedItemId: state.selectedItemId,
    hasPendingJumpTarget,
    coverHeight,
    bar,
  };
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    position: "absolute",
    top: theme.spacing[2],
    right: theme.spacing[3],
    zIndex: 10,
    maxWidth: "100%",
  },
  error: {
    flexDirection: "row",
    alignItems: "center",
    padding: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
  },
  errorText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm, flex: 1 },
}));
