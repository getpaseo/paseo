import React from "react";
import { View } from "react-native";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { afterEach, expect, it } from "vitest";
import { cdp } from "vitest/browser";
import { PressHighlight } from "./press-highlight.native";
import { PressHighlight as AndroidPressHighlight } from "./press-highlight.android";
import { PressHighlight as WebPressHighlight } from "./press-highlight";
import { PressRow } from "./press-row";
import { FloatingActionButton } from "./floating-action-button";

const rowStyle = { backgroundColor: "rgb(255, 255, 255)", borderRadius: 8 };
const highlightStyle = { backgroundColor: "rgb(20, 30, 40)" };
const defaultPressRowContentStyle = { flex: 1, minWidth: 0 };
const columnPressRowContentStyle = { flex: 1, flexDirection: "column" as const };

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

it("keeps a floating action opaque while showing its held-press feedback", async () => {
  const { getByRole } = render(
    <FloatingActionButton icon={ArrowUp} accessibilityLabel="Jump to file" onPress={onPress} />,
  );
  const button = getByRole("button", { name: "Jump to file" });
  const restingFill = getComputedStyle(button).backgroundColor;

  fireEvent.mouseDown(button, { button: 0 });
  await waitFor(() => {
    const pressedFill = getComputedStyle(button).backgroundColor;
    expect(pressedFill).not.toBe(restingFill);
    expect(pressedFill).toMatch(/^rgb\(/);
  });

  fireEvent.mouseUp(button, { button: 0 });
  await waitFor(() => expect(getComputedStyle(button).backgroundColor).toBe(restingFill));
});

it("paints the native row fill while pressed and keeps its existing corners", async () => {
  const { getByTestId } = render(
    <GestureHandlerRootView>
      <PressHighlight testID="row" style={rowStyle} highlightStyle={highlightStyle} />
    </GestureHandlerRootView>,
  );
  const row = getByTestId("row");

  fireEvent.mouseDown(row, { button: 0 });
  await waitFor(() => expect(getComputedStyle(row).backgroundColor).toBe("rgb(20, 30, 40)"));
  expect(getComputedStyle(row).borderRadius).toBe("8px");

  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(getComputedStyle(row).backgroundColor).toBe("rgb(255, 255, 255)"));
});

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

it("paints the pressed fill on web and reports it, so a caller does not paint its own", async () => {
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
  await waitFor(() => expect(getComputedStyle(row).backgroundColor).toBe("rgb(20, 30, 40)"));
  expect(highlights.calls).toEqual([true]);

  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(getComputedStyle(row).backgroundColor).toBe("rgb(255, 255, 255)"));
  expect(highlights.calls).toEqual([true, false]);
});

it("leaves the Android row surface alone while pressed and clips the ripple to its corners", () => {
  const highlights = recordHighlights();
  const { getByTestId } = render(
    <AndroidPressHighlight
      testID="row"
      testOnly_pressed
      style={rowStyle}
      highlightStyle={highlightStyle}
      onHighlightChange={highlights.record}
    />,
  );
  const row = getComputedStyle(getByTestId("row"));

  expect(row.backgroundColor).toBe("rgb(255, 255, 255)");
  expect(row.borderRadius).toBe("8px");
  expect(row.overflow).toBe("hidden");
  expect(highlights.calls).toEqual([]);
});

it("keeps Android rows unclipped through drag and release without a ripple", async () => {
  const presses = recordPresses();
  const { getByTestId, rerender } = render(
    <AndroidPressHighlight
      testID="row"
      style={borderedRowStyle}
      onPress={onPress}
      onPressIn={presses.onPressIn}
      onPressOut={presses.onPressOut}
    />,
  );
  const row = getByTestId("row");
  expect(getComputedStyle(row).overflow).toBe("visible");
  expect(getComputedStyle(row).borderTopWidth).toBe("1px");
  fireEvent.mouseDown(row, { button: 0 });
  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(presses.calls).toEqual(["in", "out"]));

  rerender(<AndroidPressHighlight testID="row" style={rowStyle} />);
  expect(getComputedStyle(row).overflow).toBe("visible");
  expect(getComputedStyle(row).borderTopWidth).toBe("0px");
  expect(getComputedStyle(row).borderRadius).toBe("8px");
});

it("keeps the caller's border and press handlers on the Android ripple row", async () => {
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

  expect(getComputedStyle(row).borderTopWidth).toBe("1px");
  fireEvent.mouseDown(row, { button: 0 });
  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(presses.calls).toEqual(["in", "out"]));
});

it("paints and reports nothing on web without a pressed fill, such as a row being renamed", () => {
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
  expect(getComputedStyle(row).backgroundColor).toBe("rgb(255, 255, 255)");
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

it("keeps a press's fill and report together when the fill appears mid-press", async () => {
  resetMidPress();
  const { getByTestId, rerender } = render(<PressedRow filled={false} />);
  const row = getByTestId("row");

  fireEvent.mouseDown(row, { button: 0 });
  await waitFor(() => expect(midPress.calls).toEqual(["in"]));
  rerender(<PressedRow filled />);
  expect(getComputedStyle(row).backgroundColor).toBe("rgb(255, 255, 255)");
  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(midPress.calls).toEqual(["in", "out"]));
  expect(midPress.highlights.calls).toEqual([]);
});

it("keeps a press's fill and report together when the fill goes away mid-press", async () => {
  resetMidPress();
  const { getByTestId, rerender } = render(<PressedRow filled />);
  const row = getByTestId("row");

  fireEvent.mouseDown(row, { button: 0 });
  await waitFor(() => expect(midPress.calls).toEqual(["in"]));
  rerender(<PressedRow filled={false} />);
  expect(getComputedStyle(row).backgroundColor).toBe("rgb(20, 30, 40)");
  fireEvent.mouseUp(row, { button: 0 });
  await waitFor(() => expect(midPress.calls).toEqual(["in", "out"]));
  expect(getComputedStyle(row).backgroundColor).toBe("rgb(255, 255, 255)");
  expect(midPress.highlights.calls).toEqual([true, false]);
});

it("defaults PressRow content container to flexDirection row and allows column overrides", () => {
  const { getByTestId } = render(
    <>
      <PressRow
        testID="default-press-row"
        highlightStyle={highlightStyle}
        contentStyle={defaultPressRowContentStyle}
        onPress={onPress}
      >
        <View testID="default-child" />
      </PressRow>
      <PressRow
        testID="column-press-row"
        highlightStyle={highlightStyle}
        contentStyle={columnPressRowContentStyle}
        onPress={onPress}
      >
        <View testID="column-child" />
      </PressRow>
    </>,
  );

  const defaultContent = getByTestId("default-child").parentElement;
  const columnContent = getByTestId("column-child").parentElement;
  expect(defaultContent).not.toBeNull();
  expect(columnContent).not.toBeNull();
  expect(getComputedStyle(defaultContent!).flexDirection).toBe("row");
  expect(getComputedStyle(columnContent!).flexDirection).toBe("column");
});
