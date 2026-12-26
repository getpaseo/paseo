import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { Gesture, GestureHandlerRootView } from "react-native-gesture-handler";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cdp } from "vitest/browser";
import { DraggableList, DraggableListHandle } from "./draggable-list.native";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { RetainedPanelActivity } from "./retained-panel";
import { layoutDelivery, nextFrames } from "@/test/resize";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  host.style.cssText = "width:320px;height:480px;display:flex;flex-direction:column;";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const ROWS = ["first", "second", "third"];
const keyOfRow = (row: string) => row;
const ignoreDrop = () => {};
const ROW_STYLE = { height: 48 };
const drawn: string[] = [];
const renderRow = ({ item }: DraggableRenderItemInfo<string>) => {
  drawn.push(item);
  return <Text>{item}</Text>;
};
const renderHandleRow = ({ item }: DraggableRenderItemInfo<string>) => (
  <View testID={`row-${item}`} style={ROW_STYLE}>
    <DraggableListHandle testID={`handle-${item}`} accessibilityLabel={`Move ${item}`}>
      <Text>{item}</Text>
    </DraggableListHandle>
  </View>
);

it("follows its retained host through hide, show and hide without redrawing rows", async () => {
  const list = (
    <GestureHandlerRootView>
      <DraggableList
        data={ROWS}
        keyExtractor={keyOfRow}
        renderItem={renderRow}
        onDragEnd={ignoreDrop}
        retainedGestureHost
      />
    </GestureHandlerRootView>
  );
  // A browser has no setImmediate, so gesture handler configures reattached handlers on the next
  // frame. Its web module throws if they were replaced by then; iOS and Android ignore that. Wait
  // for the frame before changing presentation again.
  const render = async (active: boolean) => {
    await act(() =>
      root.render(<RetainedPanelActivity active={active}>{list}</RetainedPanelActivity>),
    );
    await act(() => nextFrames());
  };
  await render(true);
  await act(() => layoutDelivery(host));
  expect(host.textContent).toBe("firstsecondthird");
  drawn.length = 0;
  const disabledGesture = vi.spyOn(Gesture, "Manual");
  // A gesture has a positive handler tag only once a detector has received it.
  const lastHandlerTag = () => disabledGesture.mock.results.at(-1)?.value.handlerTag;

  // While hidden, the patched detector pairs the drag with a disabled gesture. The changed count
  // makes native handlers reattach. A second hide only reaches the detector if the show did.
  await render(false);
  expect(disabledGesture).toHaveBeenCalledTimes(1);
  expect(lastHandlerTag()).toBeGreaterThan(0);
  await render(true);
  expect(disabledGesture).toHaveBeenCalledTimes(1);
  await render(false);
  expect(disabledGesture).toHaveBeenCalledTimes(2);
  expect(lastHandlerTag()).toBeGreaterThan(0);

  expect(drawn).toEqual([]);
});

// Real touches, so gesture handler decides who gets them.
function fingerOn(element: Element) {
  // The runner scales the test frame to fit its window, and touches are placed in the window.
  const frame = window.frameElement?.getBoundingClientRect();
  const scale = frame ? frame.width / window.innerWidth : 1;
  const box = element.getBoundingClientRect();
  const x = (frame?.left ?? 0) + (box.left + box.width / 2) * scale;
  const y = (frame?.top ?? 0) + (box.top + box.height / 2) * scale;
  const send = async (type: "touchStart" | "touchMove" | "touchEnd", dy?: number) => {
    const touchPoints = dy === undefined ? [] : [{ x, y: y + dy * scale }];
    await cdp().send("Input.dispatchTouchEvent", { type, touchPoints });
    await act(() => nextFrames());
  };
  return {
    down: () => send("touchStart", 0),
    moveBy: (dy: number) => send("touchMove", dy),
    up: () => send("touchEnd"),
  };
}

/** A list that leaves scrolling to its page, and what its gestures do with a touch. */
async function renderPageHostedList() {
  const onDragBegin = vi.fn();
  const pan = vi.spyOn(Gesture, "Pan");
  await act(() =>
    root.render(
      <GestureHandlerRootView>
        <DraggableList
          data={ROWS}
          keyExtractor={keyOfRow}
          renderItem={renderHandleRow}
          onDragBegin={onDragBegin}
          onDragEnd={ignoreDrop}
          scrollEnabled={false}
          useDragHandle
        />
      </GestureHandlerRootView>,
    ),
  );
  // In a browser the detector attaches its handlers on the frame after it mounts.
  await act(() => nextFrames());
  await act(() => nextFrames());

  // Watch every pan the list made: which of them reaches the screen is its business.
  const gaveUp = vi.fn();
  for (const { value } of pan.mock.results) {
    const { onTouchesMove } = value.handlers;
    value.handlers.onTouchesMove = (
      event: Parameters<NonNullable<typeof onTouchesMove>>[0],
      manager: { fail: () => void },
    ) => {
      const fail = () => {
        gaveUp();
        manager.fail();
      };
      onTouchesMove?.(event, { ...manager, fail });
    };
  }
  const element = (testID: string) => host.querySelector(`[data-testid="${testID}"]`)!;
  return { gaveUp, element, onDragBegin };
}

// Only a device shows the page scrolling. What a browser can show is that the pan itself gives the
// touch up, with the finger still down.
it("gives up a quick swipe on a row nobody is holding", async () => {
  const { gaveUp, element, onDragBegin } = await renderPageHostedList();
  const finger = fingerOn(element("row-third"));

  await finger.down();
  await finger.moveBy(-80);
  const gaveUpWhileDown = gaveUp.mock.calls.length;
  // Lift before asserting: a finger left down would break the next test too.
  await finger.up();

  expect(gaveUpWhileDown).toBe(1);
  expect(onDragBegin).not.toHaveBeenCalled();
});

// The drop is checked on a device: in a browser the pan stops hearing the finger once a drag begins.
it("starts a drag when a row's handle is held", async () => {
  const { element, onDragBegin } = await renderPageHostedList();
  const finger = fingerOn(element("handle-first"));

  await finger.down();
  await vi.waitFor(() => expect(onDragBegin).toHaveBeenCalledTimes(1));
  await finger.up();
});
