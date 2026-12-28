// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { handTurnedFrames, RENDERING_TIMEOUT_MS, renderOnPage } from "./hand-turned";
import type { MockupStateId } from "./states";
import { createMockupPlayer, MockupWindow } from "./window";

// jsdom has no layout to scroll, and reports an error when the router or an animation tries.
beforeAll(() => {
  window.scrollTo = () => undefined;
});
afterEach(cleanup);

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
      const page = await renderOnPage(<MockupWindow player={player} />);
      translatePage(page);
      expect(page.textContent).not.toContain(`[${shows}]`);

      act(() => player.start());
      await clock.playToEnd();

      expect(page.textContent).toContain(`[${shows}]`);
    },
    RENDERING_TIMEOUT_MS,
  );
});
