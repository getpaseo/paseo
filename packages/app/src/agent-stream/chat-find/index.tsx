import type { ChatFindProps, ChatFindExpansionProps } from "./types";

export { ChatFindRow } from "./surface";

export function ChatFind({ children }: ChatFindProps) {
  return children;
}
export function ChatFindExpansion({ children }: ChatFindExpansionProps) {
  return children(false);
}
/** Native has no chat find of its own, so nothing is selected unless a caller provides it. */
export {
  ChatFindPendingJumpProvider,
  ChatFindSelectionProvider,
  useChatFindHasPendingJumpTarget,
  useChatFindSelectedMessageId,
} from "./selection";
