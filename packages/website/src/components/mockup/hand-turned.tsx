import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { LocaleProvider } from "~/i18n";
import type { Frames } from "./player";

/** The longest frame the player counts in full, so a demo plays in as few renders as it can. */
const FRAME_MS = 64;
/** Every frame renders the whole window, which takes a busy machine a while. */
export const RENDERING_TIMEOUT_MS = 60_000;

/** Animation frames that pass only when the test turns them, so no browser's speed matters. */
export function handTurnedFrames() {
  let now = 0;
  let pending: ((now: number) => void) | null = null;
  const frames: Frames = {
    now: () => now,
    request(callback) {
      pending = callback;
      return 1;
    },
    cancel() {
      pending = null;
    },
    reducedMotion: () => false,
  };
  return {
    frames,
    /** Turns one frame. Returns whether the player had asked for it. */
    turn(): boolean {
      const callback = pending;
      if (!callback) return false;
      pending = null;
      now += FRAME_MS;
      callback(now);
      return true;
    },
    /** Turns frames until the player asks for no more: the demo has reached its end. */
    async playToEnd() {
      let playing = true;
      while (playing) {
        playing = await act(async () => this.turn());
      }
    },
  };
}

/** Renders on an English page, which is where a mockup's labels come from. */
export async function renderOnPage(content: ReactNode): Promise<HTMLElement> {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <LocaleProvider>{content}</LocaleProvider>,
    }),
    history: createMemoryHistory(),
  });
  await router.load();
  return render(<RouterProvider router={router} />).container;
}
