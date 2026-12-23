// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { handTurnedFrames, renderOnPage } from "../hand-turned";
import { createMockupPlayer } from "../window";
import { PhoneReveal, PluginPhone, RevealCaption } from "./plugin-reveal";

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

async function openReveal() {
  const clock = handTurnedFrames();
  const player = createMockupPlayer("extend", { opensOnMessage: true, frames: clock.frames });
  await renderOnPage(
    <PhoneReveal player={player} replayLabel="Play again">
      <RevealCaption className="">On a phone</RevealCaption>
      <PluginPhone className="" />
    </PhoneReveal>,
  );
  act(() => player.start());
  return { clock, player };
}

describe("PhoneReveal", () => {
  it("shows the plugin on a phone when the plugins demo ends, and not before", async () => {
    const { clock } = await openReveal();
    expect(screen.queryByText("On a phone")).toBeNull();

    await clock.playToEnd();

    expect(screen.getByText("On a phone")).toBeTruthy();
    expect(screen.getByText("app-tests (macos)")).toBeTruthy();
  });

  it("plays the demo again from its opening frame when the backdrop is clicked", async () => {
    const { clock, player } = await openReveal();
    const opening = player.elapsed("extend");
    await clock.playToEnd();

    fireEvent.click(screen.getByRole("button", { name: "Play again" }));

    expect(player.elapsed("extend")).toBe(opening);
    await waitFor(() => expect(screen.queryByText("On a phone")).toBeNull());
    await clock.playToEnd();
    expect(screen.getByText("On a phone")).toBeTruthy();
  });

  it("leaves when another scene is picked", async () => {
    const { clock, player } = await openReveal();
    await clock.playToEnd();

    act(() => player.select("remote"));

    await waitFor(() => expect(screen.queryByText("On a phone")).toBeNull());
  });
});
