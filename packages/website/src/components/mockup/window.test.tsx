// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { LocaleProvider } from "~/i18n";
import type { Frames, ScenePlayer } from "./player";
import type { MockupStateId } from "./states";
import { createMockupPlayer, MockupWindow } from "./window";

// jsdom has no layout to scroll, and reports an error when the router or an animation tries.
beforeAll(() => {
  window.scrollTo = () => undefined;
});
afterEach(cleanup);

/** The longest frame the player counts in full, so a demo plays in as few renders as it can. */
const FRAME_MS = 64;
/** Every frame renders the whole window, which takes a busy machine a while. */
const RENDERING_TIMEOUT_MS = 60_000;

/** Animation frames that pass only when the test turns them, so no browser's speed matters. */
function handTurnedFrames() {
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
  };
}

/** Rewrites text the way a browser's translator does: each text node becomes an element. */
function translatePage(root: HTMLElement) {
  function translate() {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const added: Text[] = [];
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      if (text.parentElement?.tagName !== "FONT") added.push(text);
    }
    for (const text of added) {
      const font = document.createElement("font");
      font.textContent = `[${text.data}]`;
      text.replaceWith(font);
    }
  }
  new MutationObserver(translate).observe(root, { childList: true, subtree: true });
  translate();
}

/** The window on an English page, which is where its labels come from. */
async function renderWindow(player: ScenePlayer): Promise<HTMLElement> {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <LocaleProvider>
          <MockupWindow player={player} />
        </LocaleProvider>
      ),
    }),
    history: createMemoryHistory(),
  });
  await router.load();
  return render(<RouterProvider router={router} />).container;
}

describe("MockupWindow", () => {
  it.each<{ scene: MockupStateId; shows: string }>([
    {
      scene: "orchestrate",
      shows: "All three are launched. Paseo will notify me when each one finishes.",
    },
    { scene: "extend", shows: "Reloaded. The radar now lists the failing check under the tiles." },
    { scene: "review", shows: "Feedback sent to Codex" },
  ])(
    "plays the $scene demo to its end while the browser translates it",
    async ({ scene, shows }) => {
      const clock = handTurnedFrames();
      const player = createMockupPlayer(scene, { frames: clock.frames });
      const page = await renderWindow(player);
      translatePage(page);
      expect(page.textContent).not.toContain(`[${shows}]`);

      act(() => player.start());
      let playing = true;
      while (playing) {
        playing = await act(async () => clock.turn());
      }

      expect(page.textContent).toContain(`[${shows}]`);
    },
    RENDERING_TIMEOUT_MS,
  );
});
