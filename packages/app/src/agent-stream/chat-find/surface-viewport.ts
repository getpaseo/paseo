import type { ChatFindOperations } from "./model";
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
      return new Promise((resolve, reject) => {
        const deadline = now() + 5000;
        let done = false;
        const finish = () => {
          done = true;
          signal.removeEventListener("abort", cancelled);
        };
        const cancelled = () => {
          finish();
          reject(new Error("Search cancelled"));
        };
        // A step within a message already counted must not drop its highlight for a frame, so
        // the first pass runs before React renders the clear that preceded this reveal.
        surfaces.show(messageId, query, null);
        const poll = () => {
          if (done) return;
          if (now() >= deadline) {
            finish();
            reject(new Error("Could not reveal this match; retry"));
            return;
          }
          const { visibleMessageIds, revealLoadedMessage, viewportRef } = getBindings();
          if (!visibleMessageIds.has(messageId)) {
            revealLoadedMessage(messageId);
            nextFrame(poll);
            return;
          }
          const count = surfaces.count(messageId);
          if (count === null) {
            nextFrame(poll);
            return;
          }
          if (count === 0) {
            finish();
            resolve({ occurrence: 0, count: 0 });
            return;
          }
          const index = occurrence < 0 ? count - 1 : Math.min(occurrence, count - 1);
          surfaces.show(messageId, query, index);
          const active = surfaces.active();
          if (!active) {
            nextFrame(poll);
            return;
          }
          finish();
          viewportRef.current?.scrollToMessage(
            messageId,
            active.region
              ? { signal, region: () => surfaces.active()?.region ?? null }
              : { signal },
          );
          resolve({ occurrence: index, count });
        };
        if (signal.aborted) {
          cancelled();
          return;
        }
        signal.addEventListener("abort", cancelled, { once: true });
        poll();
      });
    },
  };
}
