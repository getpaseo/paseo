import { createContext, useContext } from "react";

const SelectedMessage = createContext<string | null>(null);
const PendingJumpTarget = createContext(false);

export const ChatFindSelectionProvider = SelectedMessage.Provider;
export const ChatFindPendingJumpProvider = PendingJumpTarget.Provider;

/**
 * The message chat find has landed on, for surfaces that must keep it addressable:
 * the row that lifts its render cap, and the virtualizers that have to mount every
 * block row of it so the whole message can be counted and highlighted.
 */
export function useChatFindSelectedMessageId(): string | null {
  return useContext(SelectedMessage);
}

/**
 * True on the commit where chat find's fetched target row is present in the loaded
 * timeline and waiting to be revealed, so native viewports can skip MVCP on that commit.
 */
export function useChatFindHasPendingJumpTarget(): boolean {
  return useContext(PendingJumpTarget);
}
