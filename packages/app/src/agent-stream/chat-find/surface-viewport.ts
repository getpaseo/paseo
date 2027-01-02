import type { ChatFindOperations } from "./model";
import { occurrenceWithin, revealWhenDrawn } from "./reveal";
import type { MessageFindSurfaces } from "./surface";
import type { ChatFindProps } from "./types";

interface SurfaceViewportInput {
  getBindings(): Pick<ChatFindProps, "viewportRef" | "revealLoadedMessage" | "visibleMessageIds">;
  surfaces: MessageFindSurfaces;
  nextFrame(callback: () => void): void;
  now(): number;
}

/** Puts a match on screen where renderers search their own text and report where it is. */
export function createSurfaceViewport({
  getBindings,
  surfaces,
  nextFrame,
  now,
}: SurfaceViewportInput): Pick<ChatFindOperations, "reveal" | "clear"> {
  return {
    clear() {
      surfaces.clear();
    },
    reveal(messageId, query, occurrence, signal) {
      // A step within a message already counted must not drop its highlight for a frame, so
      // the first attempt runs before React renders the clear that preceded this reveal.
      surfaces.show(messageId, query, null);
      return revealWhenDrawn({
        messageId,
        signal,
        getBindings,
        nextFrame,
        now,
        immediately: true,
        attempt({ viewportRef }) {
          const count = surfaces.count(messageId);
          if (count === null) return null;
          if (count === 0) return { occurrence: 0, count: 0 };
          const index = occurrenceWithin(occurrence, count);
          surfaces.show(messageId, query, index);
          const active = surfaces.active();
          if (!active) return null;
          viewportRef.current?.scrollToMessage(
            messageId,
            active.region
              ? { signal, region: () => surfaces.active()?.region ?? null }
              : { signal },
          );
          return { occurrence: index, count };
        },
      });
    },
  };
}
