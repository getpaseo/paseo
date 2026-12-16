import { useEffect, useState } from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import { buildPromptLinkKey, promptLinkStore } from "@/navigation/prompt-link-store";
import { createShownPromptTracker } from "./prompt-link";
import type { UsePromptLinkInput } from "./use-prompt-link";

export type { UsePromptLinkInput };

/**
 * Publishes the prompt this chat's URL names, and jumps to the prompt a link names once the
 * timeline has loaded. Returns the jump the outline calls, so a click names its prompt at once.
 */
export function usePromptLink({
  serverId,
  agentId,
  activePrompt,
  followOutput,
  detached,
  jumpToPrompt,
  ready,
  enabled,
}: UsePromptLinkInput): (seq: number) => void {
  const key = buildPromptLinkKey(serverId, agentId);
  // One tracker per agent; a newly viewed agent starts following the end.
  const [owner, setOwner] = useState(() => ({ key, tracker: createShownPromptTracker() }));
  let tracker = owner.tracker;
  if (owner.key !== key) {
    const next = { key, tracker: createShownPromptTracker() };
    setOwner(next);
    tracker = next.tracker;
  }
  const publish = useStableEvent(() => {
    if (enabled) promptLinkStore.setShown(key, tracker.shown());
  });
  // Following the end of a detached window is not the live end, so the prompt stays named.
  const readFollowing = useStableEvent(() => {
    tracker.setFollowing(followOutput.get() && !detached);
    publish();
  });

  useEffect(() => {
    if (!enabled) return;
    const readActive = () => {
      tracker.setActive(activePrompt.getActiveSeq());
      publish();
    };
    readFollowing();
    readActive();
    const unsubscribeActive = activePrompt.subscribe(readActive);
    const unsubscribeFollowing = followOutput.subscribe(readFollowing);
    return () => {
      unsubscribeActive();
      unsubscribeFollowing();
      promptLinkStore.setShown(key, null);
    };
  }, [activePrompt, enabled, followOutput, key, publish, readFollowing, tracker]);

  useEffect(() => {
    if (enabled) readFollowing();
  }, [detached, enabled, readFollowing]);

  const jump = useStableEvent((seq: number) => {
    tracker.jump(seq);
    publish();
    jumpToPrompt(seq);
  });

  useEffect(() => {
    if (!enabled || !ready) return;
    const takeRequest = () => {
      // Taken before the jump publishes, so the store notification doesn't take it twice.
      const seq = promptLinkStore.takeRequest(key);
      if (seq !== undefined) jump(seq);
    };
    takeRequest();
    return promptLinkStore.subscribe(takeRequest);
  }, [enabled, jump, key, ready]);

  return jump;
}
