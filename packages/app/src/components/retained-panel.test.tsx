/**
 * @vitest-environment jsdom
 */
import { act, render, screen } from "@testing-library/react";
import React, { memo } from "react";
import { describe, expect, it } from "vitest";
import { RetainedPanelActivity, useRetainedPanelActive } from "./retained-panel";

const renders = { watching: 0, idle: 0 };

const Watching = memo(function Watching() {
  renders.watching += 1;
  return <span data-testid="watching">{String(useRetainedPanelActive())}</span>;
});

const Idle = memo(function Idle() {
  renders.idle += 1;
  return <span data-testid="idle">{String(useRetainedPanelActive({ subscribe: false }))}</span>;
});

function Panel({ active }: { active: boolean }) {
  return (
    <RetainedPanelActivity active={active}>
      <Watching />
      <Idle />
    </RetainedPanelActivity>
  );
}

describe("useRetainedPanelActive", () => {
  it("leaves a control that does not subscribe alone when its panel is hidden and shown", () => {
    const view = render(<Panel active />);

    act(() => view.rerender(<Panel active={false} />));

    expect(screen.getByTestId("watching").textContent).toBe("false");
    expect(screen.getByTestId("idle").textContent).toBe("true");

    act(() => view.rerender(<Panel active />));

    expect(renders).toEqual({ watching: 3, idle: 1 });
  });
});
