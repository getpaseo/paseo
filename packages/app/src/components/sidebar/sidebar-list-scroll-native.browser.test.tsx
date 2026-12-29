import { RetainedPanelActivity } from "@/components/retained-panel";
import { takeSidebarJump, useSidebarJump } from "./sidebar-jump";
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
type NativeContainerProps = Pick<
  ComponentProps<typeof ScrollView>,
  "style" | "testID" | "onContentSizeChange"
> & {
  ref?: React.Ref<ScrollView>;
  onScrollBeginDrag: () => void;
  renderItem: () => React.ReactNode;
};
vi.mock("react-native-gesture-handler", async (original) => ({
  ...(await original<typeof import("react-native-gesture-handler")>()),
  FlatList({ onContentSizeChange, onScrollBeginDrag, renderItem, ...props }: NativeContainerProps) {
    native.contentSizeChanged = onContentSizeChange;
    native.beginDrag = onScrollBeginDrag;
    const { style, testID, ref } = props;
    return (
      <ScrollView ref={ref} style={style} testID={testID}>
        {renderItem()}
      </ScrollView>
    );
  },
}));

const containerStyle = { height: 160 };
const gapStyle = { height: 800 };
const rowStyle = { height: 40 };

function Row() {
  return <View {...useSidebarRevealRow("workspace:target")} testID="row" style={rowStyle} />;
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
  act(() => store.setState({ request: { key: "workspace:target", complete: false } }));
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

it("cancels the queued row frame when a native drag starts", async () => {
  const store = createSidebarRowRevealStore();
  const tree = render(
    <View style={containerStyle}>
      <SidebarRowRevealContext.Provider value={store}>
        <SidebarListScroll testID="scroll">
          <View style={gapStyle} />
          <Row />
        </SidebarListScroll>
      </SidebarRowRevealContext.Provider>
    </View>,
  );
  const jump = { kind: "workspace" as const, key: "target" };
  act(() => {
    useSidebarJump.setState({ pending: jump });
    takeSidebarJump(jump, store, { groupMode: "project", visibleWorkspaceKey: "target" });
  });
  act(() => native.beginDrag!());
  await new Promise(requestAnimationFrame);
  expect(tree.getByTestId("scroll").scrollTop).toBe(0);
  expect(store.getState().request).toBeNull();
  expect(useSidebarJump.getState().pending).toBeNull();
});

it.each([true, false])(
  "a native drag cancels a jump waiting for the directory only in the active list (%s)",
  (active) => {
    const store = createSidebarRowRevealStore();
    render(
      <RetainedPanelActivity active={active}>
        <SidebarRowRevealContext.Provider value={store}>
          <SidebarListScroll testID="scroll">
            <Row />
          </SidebarListScroll>
        </SidebarRowRevealContext.Provider>
      </RetainedPanelActivity>,
    );
    const jump = { kind: "workspace" as const, key: "target" };
    try {
      act(() => {
        useSidebarJump.setState({ pending: jump });
        expect(
          takeSidebarJump(jump, store, { groupMode: "project", visibleWorkspaceKey: null }),
        ).toBe(false);
        native.beginDrag!();
      });
      expect(useSidebarJump.getState().pending).toBe(active ? null : jump);
      if (active)
        expect(
          takeSidebarJump(jump, store, { groupMode: "project", visibleWorkspaceKey: "target" }),
        ).toBe(false);
    } finally {
      useSidebarJump.setState({ pending: null });
    }
  },
);
