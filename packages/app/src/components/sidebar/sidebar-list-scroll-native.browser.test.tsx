import React, { type ComponentProps } from "react";
import { ScrollView, View } from "react-native";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  createSidebarRowRevealStore,
  SidebarListScroll,
  SidebarRowRevealContext,
  useSidebarRevealRow,
} from "./sidebar-list-scroll";

vi.mock("@/constants/platform", async (original) => ({
  ...(await original<typeof import("@/constants/platform")>()),
  isNative: true,
}));
const native = vi.hoisted(() => ({
  contentSizeChanged: undefined as ComponentProps<typeof ScrollView>["onContentSizeChange"],
  beginDrag: undefined as (() => void) | undefined,
}));
type NativeContainerProps = Omit<ComponentProps<typeof ScrollView>, "onScrollBeginDrag"> & {
  onScrollBeginDrag: () => void;
};
vi.mock("react-native-draggable-flatlist", () => ({
  NestableScrollContainer({
    onContentSizeChange,
    onScrollBeginDrag,
    ...props
  }: NativeContainerProps) {
    native.contentSizeChanged = onContentSizeChange;
    native.beginDrag = onScrollBeginDrag;
    return <ScrollView {...props} />;
  },
}));

const containerStyle = { height: 160 };
const gapStyle = { height: 800 };
const rowStyle = { height: 40 };

function Row() {
  return <View {...useSidebarRevealRow("target")} testID="row" style={rowStyle} />;
}

afterEach(cleanup);

it("keeps the native jump at the top as cells resize until a drag cancels corrections", async () => {
  const store = createSidebarRowRevealStore();
  const list = (beforeRow: typeof gapStyle) => (
    <View style={containerStyle}>
      <SidebarRowRevealContext.Provider value={store}>
        <SidebarListScroll testID="scroll">
          <View style={beforeRow} />
          <Row />
          <View style={gapStyle} />
        </SidebarListScroll>
      </SidebarRowRevealContext.Provider>
    </View>
  );
  const tree = render(list(gapStyle));
  act(() => store.setState({ request: { key: "target", complete: false } }));
  await waitFor(() => expect(store.getState().request?.complete).toBe(true));
  const scroll = tree.getByTestId("scroll");
  expect(scroll.scrollTop).toBe(gapStyle.height);
  const offset = gapStyle.height + 60;
  tree.rerender(list({ height: offset }));
  act(() => native.contentSizeChanged!(320, 1700));
  await waitFor(() => expect(scroll.scrollTop).toBe(offset));
  const row = tree.getByTestId("row");
  let finish: (() => void) | undefined;
  const measure = vi
    .spyOn(row as unknown as View, "measureInWindow")
    .mockImplementation((callback) => {
      const { x, y, width, height } = row.getBoundingClientRect();
      finish = () => callback(x, y + 60, width, height);
    });
  try {
    act(() => native.contentSizeChanged!(320, 1700));
    expect(measure).toHaveBeenCalledTimes(1);
    act(() => native.beginDrag!());
    await act(async () => {
      finish!();
    });
    expect(scroll.scrollTop).toBe(offset);
    act(() => native.contentSizeChanged!(320, 1800));
    expect(measure).toHaveBeenCalledTimes(1);
  } finally {
    measure.mockRestore();
  }
});
