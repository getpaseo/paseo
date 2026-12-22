import React from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { cdp } from "vitest/browser";
import { PressHighlight as AndroidPressHighlight } from "./press-highlight.android";
import { PressHighlight as WebPressHighlight } from "./press-highlight";

const rowStyle = { backgroundColor: "rgb(255, 255, 255)", borderRadius: 8 };
const highlightStyle = { backgroundColor: "rgb(20, 30, 40)" };

afterEach(cleanup);

function onPress() {}

function recordPresses() {
  const calls: string[] = [];
  return {
    calls,
    onPressIn: () => calls.push("in"),
    onPressOut: () => calls.push("out"),
  };
}

const borderedRowStyle = { ...rowStyle, borderWidth: 1, borderColor: "rgb(0, 0, 0)" };

function recordHighlights() {
  const calls: boolean[] = [];
  return { calls, record: (highlighted: boolean) => calls.push(highlighted) };
}

function recordHover() {
  const calls: string[] = [];
  return {
    calls,
    onHoverIn: () => calls.push("enter"),
    onHoverOut: () => calls.push("leave"),
  };
}

it("resumes hover after leaving a nested action and releases the previous pointer target on exit", async () => {
  const hover = recordHover();
  const { getByTestId } = render(
    <WebPressHighlight testID="row" onHoverIn={hover.onHoverIn} onHoverOut={hover.onHoverOut}>
      <WebPressHighlight testID="action" />
    </WebPressHighlight>,
  );
  const row = getByTestId("row");
  const action = getByTestId("action");
  const previous = new WeakRef(document.body.appendChild(document.createElement("section")));

  fireEvent.pointerEnter(row, { pointerType: "mouse", relatedTarget: previous.deref() });
  fireEvent.pointerEnter(action, { pointerType: "mouse", relatedTarget: row });
  fireEvent.pointerLeave(action, { pointerType: "mouse", relatedTarget: row });
  fireEvent.pointerLeave(row, { pointerType: "mouse" });
  expect(hover.calls).toEqual(["enter", "leave", "enter", "leave"]);

  previous.deref()?.remove();
  await cdp().send("HeapProfiler.collectGarbage");
  expect(previous.deref()).toBeUndefined();
});

it("reports pressed highlight changes on web so a caller does not paint its own", async () => {
  const highlights = recordHighlights();
  const { getByTestId } = render(
    <WebPressHighlight
      testID="row"
      style={rowStyle}
      highlightStyle={highlightStyle}
      onHighlightChange={highlights.record}
      onPress={onPress}
    />,
  );
  const row = getByTestId("row");

  fireEvent.mouseDown(row, { button: 0 });
  await waitFor(() => expect(highlights.calls).toEqual([true]));

  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(highlights.calls).toEqual([true, false]));
});

it("does not report highlight changes on Android ripple rows while pressed", () => {
  const highlights = recordHighlights();
  render(
    <AndroidPressHighlight
      testID="row"
      testOnly_pressed
      style={rowStyle}
      highlightStyle={highlightStyle}
      onHighlightChange={highlights.record}
    />,
  );

  expect(highlights.calls).toEqual([]);
});

it("fires press handlers on the Android ripple row", async () => {
  const presses = recordPresses();
  const { getByTestId } = render(
    <AndroidPressHighlight
      testID="row"
      style={borderedRowStyle}
      highlightStyle={highlightStyle}
      onPressIn={presses.onPressIn}
      onPressOut={presses.onPressOut}
      onPress={onPress}
    />,
  );
  const row = getByTestId("row");

  fireEvent.mouseDown(row, { button: 0 });
  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(presses.calls).toEqual(["in", "out"]));
});

it("reports nothing on web without a pressed fill, such as a row being renamed", () => {
  const highlights = recordHighlights();
  const { getByTestId } = render(
    <WebPressHighlight
      testID="row"
      style={rowStyle}
      onHighlightChange={highlights.record}
      onPress={onPress}
    />,
  );
  const row = getByTestId("row");

  fireEvent.mouseDown(row, { button: 0 });
  fireEvent.mouseUp(row, { button: 0 });
  expect(highlights.calls).toEqual([]);
});

const midPress = { ...recordPresses(), highlights: recordHighlights() };

function PressedRow({ filled }: { filled: boolean }) {
  return (
    <WebPressHighlight
      testID="row"
      style={rowStyle}
      highlightStyle={filled ? highlightStyle : undefined}
      onHighlightChange={midPress.highlights.record}
      onPressIn={midPress.onPressIn}
      onPressOut={midPress.onPressOut}
      onPress={onPress}
    />
  );
}

function resetMidPress() {
  midPress.calls.length = 0;
  midPress.highlights.calls.length = 0;
}

it("keeps highlight reporting suppressed when the fill appears mid-press", async () => {
  resetMidPress();
  const { getByTestId, rerender } = render(<PressedRow filled={false} />);
  const row = getByTestId("row");

  fireEvent.mouseDown(row, { button: 0 });
  await waitFor(() => expect(midPress.calls).toEqual(["in"]));
  rerender(<PressedRow filled />);
  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(midPress.calls).toEqual(["in", "out"]));
  expect(midPress.highlights.calls).toEqual([]);
});

it("completes the highlight report when the fill goes away mid-press", async () => {
  resetMidPress();
  const { getByTestId, rerender } = render(<PressedRow filled />);
  const row = getByTestId("row");

  fireEvent.mouseDown(row, { button: 0 });
  await waitFor(() => expect(midPress.calls).toEqual(["in"]));
  rerender(<PressedRow filled={false} />);
  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(midPress.calls).toEqual(["in", "out"]));
  expect(midPress.highlights.calls).toEqual([true, false]);
});
