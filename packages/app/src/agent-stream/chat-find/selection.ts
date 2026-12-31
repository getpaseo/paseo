import { createContext, useContext } from "react";

const SelectedMessage = createContext<string | null>(null);

export const ChatFindSelectionProvider = SelectedMessage.Provider;

/**
 * The message chat find has landed on, for surfaces that must keep it addressable:
 * the row that lifts its render cap, and the virtualizers that have to mount every
 * block row of it so the whole message can be counted and highlighted.
 */
export function useChatFindSelectedMessageId(): string | null {
  return useContext(SelectedMessage);
}
