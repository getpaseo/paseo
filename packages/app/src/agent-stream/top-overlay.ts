import { createContext, useContext } from "react";
import { isNative } from "@/constants/platform";

/** The native viewport reserves top padding under the overlay; web stays in flow. */
export const supportsStreamTopOverlay = isNative;

// The top of the timeline is covered in two ways. The overlay inset is room the content leaves for
// chrome above it, so the timeline pads its rows by it. A cover floats over the rows without moving
// them. Jumps and the reading line stay clear of both.
const StreamTopOverlayContext = createContext(0);
const StreamTopCoverContext = createContext(0);

/** Top padding the containing layout reserves in the content, in points. */
export const StreamTopOverlayProvider = StreamTopOverlayContext.Provider;

/** Height of a surface floating over the top of the timeline, in points. */
export const StreamTopCoverProvider = StreamTopCoverContext.Provider;

export function useStreamTopOverlayInset(): number {
  return useContext(StreamTopOverlayContext);
}

/** How far down from its top the timeline is hidden. */
export function useStreamTopClearance(): number {
  return useContext(StreamTopOverlayContext) + useContext(StreamTopCoverContext);
}
