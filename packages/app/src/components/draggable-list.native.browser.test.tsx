import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
// The module the gesture detector attaches handlers through. It has no public export.
// @ts-expect-error The library ships no type declaration beside its built module.
import GestureModule from "react-native-gesture-handler/lib/module/RNGestureHandlerModule";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraggableList } from "./draggable-list.native";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { RetainedPanelActivity } from "./retained-panel";
import { layoutDelivery } from "@/test/resize";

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

it("reattaches its gestures, without redrawing rows, as its retained host hides and shows", async () => {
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
  // The detector attaches in a microtask, which an awaited `act` runs.
  const render = (active: boolean) =>
    act(async () =>
      root.render(<RetainedPanelActivity active={active}>{list}</RetainedPanelActivity>),
    );
  await render(true);
  await act(() => layoutDelivery(host));
  expect(host.textContent).toBe("firstsecondthird");
  drawn.length = 0;
  const attach = vi.spyOn(GestureModule, "attachGestureHandler");

  // Native handlers only reattach when their number changes. While hidden, the patched detector
  // adds a disabled gesture to the drag.
  await render(false);
  expect(attach).toHaveBeenCalledTimes(2);
  attach.mockClear();
  await render(true);
  expect(attach).toHaveBeenCalledTimes(1);

  expect(drawn).toEqual([]);
});
