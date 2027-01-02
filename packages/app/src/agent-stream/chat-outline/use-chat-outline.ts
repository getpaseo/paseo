import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { AgentTimelinePromptIndexPayload } from "@getpaseo/client/internal/daemon-client";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import {
  TIMELINE_PROMPT_JUMP_PAGE_SIZE,
  planTimelinePromptJump,
} from "@/timeline/timeline-sync-plan";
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
const MAX_PREFETCHED_PAGES = 4;

type PrefetchedTimelinePage = Awaited<
  ReturnType<ReturnType<typeof getHostRuntimeStore>["prefetchAgentTimelinePage"]>
>;
type PromptJumpRequest = ReturnType<typeof planTimelinePromptJump>;

interface PendingPromptJump {
  requestId: number;
  seq: number;
  fetchSettled: boolean;
}

export interface UseChatOutlineInput {
  agentId: string;
  serverId: string;
  timelineEpoch: string | null;
  rewindSeq?: number | null;
  tail: StreamItem[];
  head: StreamItem[] | undefined;
  enabled: boolean;
  viewportRef: RefObject<StreamViewportHandle | null>;
  onJumpError: () => void;
  // Message ids of the history the viewport has mounted. Live head messages are always mounted.
  mountedHistoryMessageIds?: ReadonlySet<string>;
  revealLoadedMessage?: (messageId: string) => boolean;
}

export interface ChatOutline {
  prompts: ChatOutlinePrompt[];
  activePrompt: ActivePromptSource;
  hasPendingJumpTarget: boolean;
  prefetchPromptJump: (seq: number) => void;
  jumpToPrompt: (seq: number) => void;
  reportReadingPosition: (seq: number | null) => void;
}

function buildPrefetchKey(epoch: string, seq: number): string {
  return `${epoch}:${seq}:${TIMELINE_PROMPT_JUMP_PAGE_SIZE}`;
}

function touchPrefetchedPage(
  cache: Map<string, PrefetchedTimelinePage>,
  key: string,
  page: PrefetchedTimelinePage,
): void {
  cache.delete(key);
  cache.set(key, page);
  while (cache.size > MAX_PREFETCHED_PAGES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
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

function findLoadedItem(
  tail: StreamItem[],
  head: StreamItem[],
  predicate: (item: StreamItem) => boolean,
): StreamItem | undefined {
  return tail.find(predicate) ?? head.find(predicate);
}

function matchesPromptCursor(item: StreamItem, seq: number, timelineEpoch: string | null): boolean {
  return item.timelineCursor?.seq === seq && item.timelineCursor?.epoch === timelineEpoch;
}

export function useChatOutline({
  agentId,
  serverId,
  timelineEpoch,
  rewindSeq = null,
  tail,
  head,
  enabled,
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
  // Tracks the mounted chat/epoch so unmounting or switching chats cancels in-flight clicks.
  const activeChatVersionRef = useRef(0);
  // Tracks cache invalidations (including rewinds) so pre-rewind pages are never buffered or applied.
  const prefetchCacheVersionRef = useRef(0);
  const prefetchedPagesRef = useRef(new Map<string, PrefetchedTimelinePage>());
  const inFlightPrefetchesRef = useRef(new Map<string, Promise<PrefetchedTimelinePage>>());
  // The newest loaded prompt the held index was requested for.
  const indexedPromptSeqRef = useRef<number | null>(null);
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  // A disabled outline (every native viewport) must not pay for the timeline per delta.
  const loadedTail = enabled ? tail : NO_STREAM_ITEMS;
  const loadedHead = enabled ? (head ?? NO_STREAM_ITEMS) : NO_STREAM_ITEMS;
  const prompts = enabled ? (index?.prompts ?? NO_PROMPTS) : NO_PROMPTS;

  // The viewed timeline already owns live delivery and reconnect catch-up. Its complete
  // loaded items (including rows outside the mounted window) invalidate the prompt index.
  // Only the head changes per streamed delta, so the tail's contribution is memoized.
  const tailPromptSeq = useMemo(
    () => latestPromptSeqIn(loadedTail, timelineEpoch),
    [loadedTail, timelineEpoch],
  );
  const latestPromptSeq = Math.max(tailPromptSeq, latestPromptSeqIn(loadedHead, timelineEpoch));

  useEffect(() => {
    indexedPromptSeqRef.current = null;
    setIndex(null);
  }, [agentId, enabled, serverId, timelineEpoch]);

  useLayoutEffect(() => {
    activeChatVersionRef.current += 1;
    return () => {
      activeChatVersionRef.current += 1;
    };
  }, [agentId, enabled, serverId, timelineEpoch]);

  useLayoutEffect(() => {
    const prefetchedPages = prefetchedPagesRef.current;
    const inFlightPrefetches = inFlightPrefetchesRef.current;
    prefetchCacheVersionRef.current += 1;
    prefetchedPages.clear();
    inFlightPrefetches.clear();
    return () => {
      prefetchCacheVersionRef.current += 1;
      prefetchedPages.clear();
      inFlightPrefetches.clear();
    };
  }, [agentId, enabled, rewindSeq, serverId, timelineEpoch]);

  // Only a timeline the daemon has served can be indexed. A draft's optimistic stream has no
  // epoch, and its id names no agent the daemon knows. A cached timeline can be on screen while
  // the host is away, so the request waits for the connection. A reconnect repeats only a request
  // that never answered; prompts sent meanwhile arrive through the timeline and move the seq.
  useEffect(() => {
    if (!enabled || timelineEpoch === null) {
      setIndex(null);
      return;
    }
    if (!client || !isConnected || indexedPromptSeqRef.current === latestPromptSeq) return;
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
            indexedPromptSeqRef.current = latestPromptSeq;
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
  }, [agentId, client, enabled, isConnected, timelineEpoch, latestPromptSeq]);

  // The transcript resolves display rows (including Markdown blocks and plugin cards) to
  // timeline positions. The outline uses the complete index, including unloaded prompts.
  const publishActivePrompt = useStableEvent(() => {
    activePrompt.publish(resolveActivePromptSeq(prompts, readingSeqRef.current));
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
  }, [prompts, publishActivePrompt]);

  const pendingTarget =
    enabled && pendingJump !== null
      ? findLoadedItem(loadedTail, loadedHead, (item) =>
          matchesPromptCursor(item, pendingJump.seq, timelineEpoch),
        )
      : undefined;
  const hasPendingJumpTarget = pendingTarget !== undefined;

  // Hand off after child LegendList's layout effect has cleared didDataChange so scrollToIndex
  // executes synchronously on the landing commit.
  useLayoutEffect(() => {
    if (pendingJump === null) return;
    const finishJump = () =>
      setPendingJump((current) => (current?.requestId === pendingJump.requestId ? null : current));
    if (pendingTarget) {
      const isMounted =
        mountedHistoryMessageIds === undefined ||
        mountedHistoryMessageIds.has(pendingTarget.id) ||
        loadedHead.includes(pendingTarget);
      if (!isMounted) {
        if (!revealLoadedMessage?.(pendingTarget.id)) finishJump();
        return;
      }
      viewportRef.current?.scrollToMessage(pendingTarget.id);
      finishJump();
      return;
    }
    if (pendingJump.fetchSettled) finishJump();
  }, [
    loadedHead,
    mountedHistoryMessageIds,
    pendingJump,
    pendingTarget,
    revealLoadedMessage,
    viewportRef,
  ]);

  const startLiveFetchJump = useStableEvent(
    (requestId: number, seq: number, request: PromptJumpRequest) => {
      setPendingJump({ requestId, seq, fetchSettled: false });
      void getHostRuntimeStore()
        .fetchAgentTimeline(serverId, agentId, request)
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
    },
  );

  const applyOrRefetchJump = useStableEvent(
    (
      requestId: number,
      seq: number,
      request: PromptJumpRequest,
      prefetched: PrefetchedTimelinePage,
    ) => {
      const outcome = getHostRuntimeStore().applyAgentTimelinePage(serverId, agentId, prefetched);
      if (outcome === "applied") {
        setPendingJump((current) => {
          if (current === null) return { requestId, seq, fetchSettled: true };
          return current.requestId === requestId ? { ...current, fetchSettled: true } : current;
        });
        return;
      }
      startLiveFetchJump(requestId, seq, request);
    },
  );

  const prefetchPromptJump = useStableEvent((seq: number) => {
    if (!enabled || !index || !client || !isConnected || timelineEpoch === null) return;
    if (index.epoch !== timelineEpoch) return;
    if (
      findLoadedItem(loadedTail, loadedHead, (item) =>
        matchesPromptCursor(item, seq, timelineEpoch),
      )
    ) {
      return;
    }
    const key = buildPrefetchKey(index.epoch, seq);
    const prefetchedPages = prefetchedPagesRef.current;
    const buffered = prefetchedPages.get(key);
    if (buffered !== undefined) {
      touchPrefetchedPage(prefetchedPages, key, buffered);
      return;
    }
    const inFlightPrefetches = inFlightPrefetchesRef.current;
    if (inFlightPrefetches.has(key)) return;

    const cacheVersion = prefetchCacheVersionRef.current;
    const request = planTimelinePromptJump({ epoch: index.epoch, seq });
    const promise = getHostRuntimeStore().prefetchAgentTimelinePage(serverId, agentId, request);
    inFlightPrefetches.set(key, promise);
    void promise.then(
      (page) => {
        if (cacheVersion !== prefetchCacheVersionRef.current) return undefined;
        if (inFlightPrefetches.get(key) === promise) {
          inFlightPrefetches.delete(key);
        }
        touchPrefetchedPage(prefetchedPages, key, page);
        return undefined;
      },
      () => {
        if (cacheVersion !== prefetchCacheVersionRef.current) return undefined;
        if (inFlightPrefetches.get(key) === promise) {
          inFlightPrefetches.delete(key);
        }
        return undefined;
      },
    );
  });

  const jumpToPrompt = useStableEvent((seq: number) => {
    nextJumpRequestIdRef.current += 1;
    setPendingJump(null);
    const loaded = findLoadedItem(loadedTail, loadedHead, (item) =>
      matchesPromptCursor(item, seq, timelineEpoch),
    );
    if (loaded) {
      if (revealLoadedMessage?.(loaded.id)) {
        const requestId = nextJumpRequestIdRef.current;
        setPendingJump({ requestId, seq, fetchSettled: true });
        return;
      }
      viewportRef.current?.scrollToMessage(loaded.id);
      return;
    }
    if (!index || (timelineEpoch !== null && index.epoch !== timelineEpoch)) return;
    const requestId = nextJumpRequestIdRef.current;
    const key = buildPrefetchKey(index.epoch, seq);
    const request = planTimelinePromptJump({ epoch: index.epoch, seq });
    const prefetchedPages = prefetchedPagesRef.current;
    const buffered = prefetchedPages.get(key);
    if (buffered !== undefined) {
      prefetchedPages.delete(key);
      applyOrRefetchJump(requestId, seq, request, buffered);
      return;
    }
    const inFlight = inFlightPrefetchesRef.current.get(key);
    if (inFlight) {
      const chatVersion = activeChatVersionRef.current;
      const cacheVersion = prefetchCacheVersionRef.current;
      setPendingJump({ requestId, seq, fetchSettled: false });
      void inFlight.then(
        (page) => {
          if (
            chatVersion !== activeChatVersionRef.current ||
            requestId !== nextJumpRequestIdRef.current
          ) {
            return undefined;
          }
          if (cacheVersion !== prefetchCacheVersionRef.current) {
            startLiveFetchJump(requestId, seq, request);
            return undefined;
          }
          prefetchedPages.delete(key);
          applyOrRefetchJump(requestId, seq, request, page);
          return undefined;
        },
        (error: unknown) => {
          if (
            chatVersion !== activeChatVersionRef.current ||
            requestId !== nextJumpRequestIdRef.current
          ) {
            return undefined;
          }
          console.warn("Failed to load a Chat outline window", error);
          onJumpError();
          setPendingJump((current) =>
            current?.requestId === requestId ? { ...current, fetchSettled: true } : current,
          );
          return undefined;
        },
      );
      return;
    }
    startLiveFetchJump(requestId, seq, request);
  });

  return {
    prompts,
    activePrompt,
    hasPendingJumpTarget,
    prefetchPromptJump,
    jumpToPrompt,
    reportReadingPosition,
  };
}
