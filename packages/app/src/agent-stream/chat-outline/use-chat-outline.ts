import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { AgentTimelinePromptIndexPayload } from "@getpaseo/client/internal/daemon-client";
import { isWeb } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import type { StreamItem } from "@/types/stream";
import type { StreamViewportHandle } from "../strategy";
import {
  createActivePromptPublisher,
  resolveActivePromptSeq,
  shouldAcceptPromptIndexEpoch,
  type ActivePromptSource,
  type ChatOutlinePrompt,
} from "./model";

const NO_PROMPTS: ChatOutlinePrompt[] = [];
const NO_STREAM_ITEMS: StreamItem[] = [];
const NO_LOADED_PROMPTS: LoadedPrompt[] = [];

type LoadedPrompt = Pick<ChatOutlinePrompt, "seq">;

interface PendingPromptJump {
  requestId: number;
  seq: number;
  fetchSettled: boolean;
  hasScrolled: boolean;
}

export interface UseChatOutlineInput {
  agentId: string;
  serverId: string;
  timelineEpoch: string | null;
  tail: StreamItem[];
  head: StreamItem[] | undefined;
  /** Shows the rail, which needs the daemon's index of every prompt. */
  enabled: boolean;
  /**
   * Tracks the reading prompt and jumps without the rail, for prompt links. Unloaded prompts
   * are reached through the timeline epoch, and the reading prompt comes from loaded history.
   */
  linkable?: boolean;
  viewportRef: RefObject<StreamViewportHandle | null>;
  onJumpError: () => void;
  // Message ids of the history the viewport has mounted. Live head messages are always mounted.
  mountedHistoryMessageIds?: ReadonlySet<string>;
  revealLoadedMessage?: (messageId: string) => boolean;
}

export interface ChatOutline {
  prompts: ChatOutlinePrompt[];
  activePrompt: ActivePromptSource;
  jumpToPrompt: (seq: number) => void;
  reportReadingPosition: (seq: number | null) => void;
}

function latestPromptSeqIn(items: StreamItem[], timelineEpoch: string | null): number {
  let latest = -1;
  for (const item of items) {
    if (item.kind === "user_message" && item.timelineCursor?.epoch === timelineEpoch) {
      latest = Math.max(latest, item.timelineCursor.seq);
    }
  }
  return latest;
}

// Loaded history is in timeline order, so its prompts come out sorted.
function collectLoadedPrompts(items: StreamItem[], timelineEpoch: string | null): LoadedPrompt[] {
  const prompts: LoadedPrompt[] = [];
  for (const item of items) {
    if (item.kind === "user_message" && item.timelineCursor?.epoch === timelineEpoch) {
      prompts.push({ seq: item.timelineCursor.seq });
    }
  }
  return prompts;
}

function findLoadedItem(
  tail: StreamItem[],
  head: StreamItem[],
  predicate: (item: StreamItem) => boolean,
): StreamItem | undefined {
  return tail.find(predicate) ?? head.find(predicate);
}

export function useChatOutline({
  agentId,
  serverId,
  timelineEpoch,
  tail,
  head,
  enabled,
  linkable = false,
  viewportRef,
  onJumpError,
  mountedHistoryMessageIds,
  revealLoadedMessage,
}: UseChatOutlineInput): ChatOutline {
  const [index, setIndex] = useState<AgentTimelinePromptIndexPayload | null>(null);
  const [pendingJump, setPendingJump] = useState<PendingPromptJump | null>(null);
  const [activePrompt] = useState(createActivePromptPublisher);
  const readingSeqRef = useRef<number | null>(null);
  const nextJumpRequestIdRef = useRef(0);
  const nextIndexRequestIdRef = useRef(0);
  // An outline that is neither shown nor linkable (every native viewport) must not pay for the
  // timeline per delta.
  const tracksTimeline = enabled || linkable;
  const loadedTail = tracksTimeline ? tail : NO_STREAM_ITEMS;
  const loadedHead = tracksTimeline ? (head ?? NO_STREAM_ITEMS) : NO_STREAM_ITEMS;
  const prompts = enabled ? (index?.prompts ?? NO_PROMPTS) : NO_PROMPTS;
  // Without the index, the reading prompt resolves against the prompts loaded around it.
  const loadedTailPrompts = useMemo(
    () => (index ? NO_LOADED_PROMPTS : collectLoadedPrompts(loadedTail, timelineEpoch)),
    [index, loadedTail, timelineEpoch],
  );

  // The viewed timeline already owns live delivery and reconnect catch-up. Its complete
  // loaded items (including rows outside the mounted window) invalidate the prompt index.
  // Only the head changes per streamed delta, so the tail's contribution is memoized.
  const tailPromptSeq = useMemo(
    () => latestPromptSeqIn(loadedTail, timelineEpoch),
    [loadedTail, timelineEpoch],
  );
  const latestPromptSeq = Math.max(tailPromptSeq, latestPromptSeqIn(loadedHead, timelineEpoch));

  useEffect(() => setIndex(null), [agentId, enabled, serverId, timelineEpoch]);

  // Only a timeline the daemon has served can be indexed. A draft's optimistic stream has no
  // epoch, and its id names no agent the daemon knows.
  useEffect(() => {
    if (!isWeb || !enabled || timelineEpoch === null) {
      setIndex(null);
      return;
    }
    const client = getHostRuntimeStore().getClient(serverId);
    if (!client) return;
    let active = true;
    const refresh = () => {
      const requestId = ++nextIndexRequestIdRef.current;
      void client
        .listAgentTimelinePrompts(agentId)
        .then((payload) => {
          if (
            active &&
            requestId === nextIndexRequestIdRef.current &&
            shouldAcceptPromptIndexEpoch(timelineEpoch, payload.epoch)
          ) {
            setIndex(payload);
          }
          return undefined;
        })
        .catch(() => undefined);
    };
    refresh();
    return () => {
      active = false;
    };
  }, [agentId, enabled, serverId, timelineEpoch, latestPromptSeq]);

  // The transcript resolves display rows (including Markdown blocks and plugin cards) to
  // timeline positions. The outline uses the complete index, including unloaded prompts.
  const publishActivePrompt = useStableEvent(() => {
    const indexed = index
      ? index.prompts
      : [...loadedTailPrompts, ...collectLoadedPrompts(loadedHead, timelineEpoch)];
    activePrompt.publish(resolveActivePromptSeq(indexed, readingSeqRef.current));
  });

  const reportReadingPosition = useStableEvent((seq: number | null) => {
    readingSeqRef.current = seq;
    publishActivePrompt();
  });

  useEffect(() => {
    nextJumpRequestIdRef.current += 1;
    setPendingJump(null);
    readingSeqRef.current = null;
    activePrompt.publish(null);
  }, [activePrompt, agentId, timelineEpoch]);

  // The transcript reports its reading position long before the index arrives, and a reader
  // who never scrolls would otherwise sit on an unmarked rail.
  useEffect(() => {
    publishActivePrompt();
  }, [prompts, loadedTailPrompts, publishActivePrompt]);

  useEffect(() => {
    if (pendingJump === null) return;
    const target = findLoadedItem(
      loadedTail,
      loadedHead,
      (item) => item.timelineCursor?.seq === pendingJump.seq,
    );
    if (target) {
      if (pendingJump.hasScrolled) return;
      const isMounted =
        mountedHistoryMessageIds === undefined ||
        mountedHistoryMessageIds.has(target.id) ||
        loadedHead.includes(target);
      if (!isMounted) {
        revealLoadedMessage?.(target.id);
        return;
      }
      viewportRef.current?.scrollToMessage?.(target.id);
      setPendingJump((current) => {
        if (current?.requestId !== pendingJump.requestId) return current;
        return { ...current, hasScrolled: true };
      });
      return;
    }
    if (pendingJump.fetchSettled) setPendingJump(null);
  }, [
    loadedHead,
    loadedTail,
    mountedHistoryMessageIds,
    pendingJump,
    revealLoadedMessage,
    viewportRef,
  ]);

  const jumpToPrompt = useStableEvent((seq: number) => {
    nextJumpRequestIdRef.current += 1;
    setPendingJump(null);
    const loaded = findLoadedItem(
      loadedTail,
      loadedHead,
      (item) => item.timelineCursor?.seq === seq,
    );
    if (loaded) {
      if (revealLoadedMessage?.(loaded.id)) {
        const requestId = nextJumpRequestIdRef.current;
        setPendingJump({ requestId, seq, fetchSettled: true, hasScrolled: false });
        return;
      }
      viewportRef.current?.scrollToMessage?.(loaded.id);
      return;
    }
    const epoch = index?.epoch ?? timelineEpoch;
    if (!epoch) return;
    const requestId = nextJumpRequestIdRef.current;
    setPendingJump({ requestId, seq, fetchSettled: false, hasScrolled: false });
    void getHostRuntimeStore()
      .fetchAgentTimeline(serverId, agentId, planTimelinePromptJump({ epoch, seq }))
      .catch((error: unknown) => {
        console.warn("Failed to load a Chat outline window", error);
        onJumpError();
      })
      .finally(() => {
        setPendingJump((current) => {
          if (current?.requestId !== requestId) return current;
          return { ...current, fetchSettled: true };
        });
      });
  });

  return { prompts, activePrompt, jumpToPrompt, reportReadingPosition };
}
