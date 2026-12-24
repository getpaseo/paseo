import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraggableList } from "./draggable-list.native";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { RetainedPanelActivity } from "./retained-panel";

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
});

const ROWS = ["first", "second", "third"];
const keyOfRow = (row: string) => row;
const ignoreDrop = () => {};
const drawn: string[] = [];
const renderRow = ({ item }: DraggableRenderItemInfo<string>) => {
  drawn.push(item);
  return <Text>{item}</Text>;
};

async function settle() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

it("does not redraw its rows when its retained host is hidden and shown", async () => {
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
  const render = (active: boolean) =>
    act(() => root.render(<RetainedPanelActivity active={active}>{list}</RetainedPanelActivity>));
  render(true);
  await settle();
  expect(host.textContent).toBe("firstsecondthird");
  drawn.length = 0;

  render(false);
  await settle();
  render(true);
  await settle();

  expect(drawn).toEqual([]);
});
