import type { ActivePromptSource } from "./model";

export interface UsePromptLinkInput {
  serverId: string;
  agentId: string;
  activePrompt: ActivePromptSource;
  followOutput: { subscribe: (listener: () => void) => () => void; get: () => boolean };
  /** The chat shows an older window that has not caught up with the live end. */
  detached: boolean;
  jumpToPrompt: (seq: number) => void;
  /** The timeline has loaded and the chat is on screen, so a link's jump can land. */
  ready: boolean;
  enabled: boolean;
}

/** Native apps have no address bar: jumps go straight to the outline. */
export function usePromptLink(input: UsePromptLinkInput): (seq: number) => void {
  return input.jumpToPrompt;
}
