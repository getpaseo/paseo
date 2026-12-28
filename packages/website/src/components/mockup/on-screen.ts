import { useInView, useReducedMotion } from "framer-motion";
import { type RefObject, useEffect } from "react";
import type { ScenePlayer } from "./player";

const ONCE = { once: true };

/**
 * Plays the opening scene once when `startLine` comes on screen, so a visitor who scrolls to it
 * sees it from the start. With reduced motion there is nothing to miss, so the finished scene
 * shows at once.
 */
export function usePlayOnScreen(player: ScenePlayer, startLine: RefObject<HTMLElement | null>) {
  const reduceMotion = useReducedMotion();
  const onScreen = useInView(startLine, ONCE);
  const ready = onScreen || reduceMotion === true;
  useEffect(() => {
    if (ready) player.start();
  }, [ready, player]);
  useEffect(() => player.stop, [player]);
}
