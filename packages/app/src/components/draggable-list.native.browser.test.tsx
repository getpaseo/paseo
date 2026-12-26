import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { Gesture, GestureHandlerRootView } from "react-native-gesture-handler";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraggableList } from "./draggable-list.native";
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
const drawn: string[] = [];
const renderRow = ({ item }: DraggableRenderItemInfo<string>) => {
  drawn.push(item);
  return <Text>{item}</Text>;
};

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

it("leaves a move to the page until a row is armed, in a list that does not scroll itself", async () => {
  const pan = vi.spyOn(Gesture, "Pan");
  await act(() =>
    root.render(
      <GestureHandlerRootView>
        <DraggableList
          data={ROWS}
          keyExtractor={keyOfRow}
          renderItem={renderRow}
          onDragEnd={ignoreDrop}
          scrollEnabled={false}
        />
      </GestureHandlerRootView>,
    ),
  );
  await act(() => nextFrames());

  // A pan that activates on movement takes a quick flick before the page's scroll view does.
  expect(pan.mock.results.at(-1)?.value.config.manualActivation).toBe(true);
});
