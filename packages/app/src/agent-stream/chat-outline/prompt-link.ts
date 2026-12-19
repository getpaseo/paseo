/**
 * The prompt a chat's URL names. While the viewport follows new output at the end it names none,
 * so a plain reload still opens at the end. Otherwise it names the prompt the reader is in, the
 * one the outline marks.
 *
 * A jump names its target at once: a link's target before its page loads, and a target that
 * lands clamped at the end, under an earlier prompt's turn. It keeps naming it until the reader's
 * prompt changes while the viewport is not following, or the viewport rejoins the end.
 */
export interface ShownPromptTracker {
  jump: (seq: number) => void;
  setFollowing: (following: boolean) => void;
  setActive: (seq: number | null) => void;
  shown: () => number | null;
}

export function createShownPromptTracker(): ShownPromptTracker {
  let jumpSeq: number | null = null;
  let following = true;
  let active: number | null = null;
  return {
    jump: (seq) => {
      jumpSeq = seq;
    },
    setFollowing: (next) => {
      if (next && !following) jumpSeq = null;
      following = next;
    },
    setActive: (next) => {
      if (next !== active && !following) jumpSeq = null;
      active = next;
    },
    shown: () => jumpSeq ?? (following ? null : active),
  };
}
