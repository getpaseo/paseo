// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { AppDemo } from "./app-demo";
import { handTurnedFrames, RENDERING_TIMEOUT_MS, renderOnPage } from "./hand-turned";
import { createMockupPlayer } from "./window";

// jsdom has no layout, so there is nothing to scroll and no size to observe.
beforeAll(() => {
  window.scrollTo = () => undefined;
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});
afterEach(cleanup);

const LAYOUT = { phoneArea: "", phone: "" };
/** Only the phone has a clock. */
const PHONE_CLOCK = "18:56";

async function openDemo() {
  const clock = handTurnedFrames();
  const player = createMockupPlayer("extend", { opensOnMessage: true, frames: clock.frames });
  await renderOnPage(
    <AppDemo
      player={player}
      label="The app"
      replayLabel="Play again"
      caption="On a phone"
      layout={LAYOUT}
    />,
  );
  act(() => player.start());
  return { clock, player };
}

/** The request is in the chat from the first frame, so the picture never starts empty. */
function expectRequestOnFirstFrame(clock: ReturnType<typeof handTurnedFrames>) {
  act(() => {
    clock.turn();
  });
  expect(screen.getByText("/paseo-plugin")).toBeTruthy();
  expect(screen.getByText("Build a release radar for PRs and failing checks.")).toBeTruthy();
}

describe("AppDemo", () => {
  it(
    "shows the plugin on a phone when the plugins demo ends, and not before",
    async () => {
      const { clock } = await openDemo();
      expect(screen.queryByText("On a phone")).toBeNull();

      await clock.playToEnd();

      expect(screen.getByText("On a phone")).toBeTruthy();
      expect(screen.getByText(PHONE_CLOCK)).toBeTruthy();
      // The failing check is on the desktop's panel and on the phone's.
      expect(screen.getAllByText("app-tests (macos)")).toHaveLength(2);
    },
    RENDERING_TIMEOUT_MS,
  );

  it(
    "plays the demo again from its opening frame when the backdrop is clicked",
    async () => {
      const { clock, player } = await openDemo();
      const opening = player.elapsed("extend");
      expectRequestOnFirstFrame(clock);
      await clock.playToEnd();

      fireEvent.click(screen.getByRole("button", { name: "Play again" }));

      expect(player.elapsed("extend")).toBe(opening);
      expectRequestOnFirstFrame(clock);
      await waitFor(() => expect(screen.queryByText("On a phone")).toBeNull());
      await clock.playToEnd();
      expect(screen.getByText("On a phone")).toBeTruthy();
    },
    RENDERING_TIMEOUT_MS,
  );

  it(
    "leaves when another scene is picked",
    async () => {
      const { clock, player } = await openDemo();
      await clock.playToEnd();

      act(() => player.select("remote"));

      await waitFor(() => expect(screen.queryByText("On a phone")).toBeNull());
    },
    RENDERING_TIMEOUT_MS,
  );
});
