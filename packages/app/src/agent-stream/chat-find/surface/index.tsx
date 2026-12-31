import type { AttachedFindSurface, ChatFindRowProps, FindableTextProps } from "./types";

export { ChatFindSurfaces } from "./context";
export { MessageFindSurfaces } from "./message-surfaces";

// Renderers here do not search their own text: web find reads the DOM, and iOS and Android have
// no chat find.
const NO_SURFACE: AttachedFindSurface = {};

export function ChatFindRow({ children }: ChatFindRowProps) {
  return children;
}
export function useFindSurface(): AttachedFindSurface {
  return NO_SURFACE;
}
export function FindableText({ children }: FindableTextProps) {
  return children;
}
