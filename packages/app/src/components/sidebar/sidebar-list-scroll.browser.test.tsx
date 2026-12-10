import React from "react";
import { takeSidebarJump, useSidebarJump } from "./sidebar-jump";
import { View } from "react-native";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  createSidebarRowRevealStore,
  SidebarListExtentProvider,
  SidebarListScroll,
  SidebarRowRevealContext,
  useSidebarRevealRow,
} from "./sidebar-list-scroll";

const rowStyle = { height: 40 };
const containerStyle = { height: 160 };
const gapStyle = { height: 800 };

function Row({ id }: { id: string }) {
  const reveal = useSidebarRevealRow(id);
  return <View {...reveal} testID={id} style={rowStyle} />;
}

afterEach(cleanup);

it.each([true, false])(
  "ignores an older measurement when the next workspace is visible: %s",
  async (visible) => {
    const store = createSidebarRowRevealStore();
    const tree = render(
      <View style={containerStyle}>
        <SidebarRowRevealContext.Provider value={store}>
          <SidebarListScroll testID="scroll">
            <View style={gapStyle} />
            <Row id="workspace:first" />
            <View style={gapStyle} />
            <Row id="workspace:last" />
          </SidebarListScroll>
        </SidebarRowRevealContext.Provider>
      </View>,
    );
    const scroll = tree.getByTestId("scroll");
    const firstRow = tree.getByTestId("workspace:first");
    const first = firstRow as unknown as View;
    let finishFirst: (() => void) | undefined;
    const measure = vi.spyOn(first, "measureInWindow").mockImplementation((callback) => {
      const { x, y, width, height } = firstRow.getBoundingClientRect();
      finishFirst = () => callback(x, y, width, height);
    });
    try {
      act(() => store.setState({ request: { key: "workspace:first", complete: false } }));
      await waitFor(() => expect(measure).toHaveBeenCalled());
      const pending = { kind: "workspace" as const, key: "last" };
      act(() => useSidebarJump.setState({ pending }));
      // The measurement may return before the filtered list has even committed.
      if (!visible) {
        await act(async () => {
          finishFirst?.();
        });
        expect(scroll.scrollTop).toBe(0);
      }
      act(() => {
        takeSidebarJump(pending, store, {
          groupMode: "project",
          visibleWorkspaceKey: visible ? "last" : null,
        });
      });
      if (visible) await waitFor(() => expect(scroll.scrollTop).toBeGreaterThan(0));
      const finalOffset = scroll.scrollTop;
      await act(async () => {
        finishFirst?.();
      });
      expect(scroll.scrollTop).toBe(finalOffset);
      if (!visible) {
        expect(finalOffset).toBe(0);
        expect(store.getState().request).toBeNull();
        expect(useSidebarJump.getState().pending).toBe(pending);
        act(() => {
          takeSidebarJump(pending, store, { groupMode: "project", visibleWorkspaceKey: "last" });
        });
        await waitFor(() => expect(scroll.scrollTop).toBeGreaterThan(0));
      }
    } finally {
      measure.mockRestore();
    }
  },
);

it.each([0, 64])(
  "keeps the final row above Archived with an initial overlap of %i",
  async (initialOverlap) => {
    const store = createSidebarRowRevealStore();
    const list = (overlap: number) => (
      <View style={containerStyle}>
        <SidebarListExtentProvider bottomOverlap={overlap}>
          <SidebarRowRevealContext.Provider value={store}>
            <SidebarListScroll testID="scroll">
              <View style={gapStyle} />
              <Row id="last" />
            </SidebarListScroll>
          </SidebarRowRevealContext.Provider>
        </SidebarListExtentProvider>
      </View>
    );
    const tree = render(list(initialOverlap));
    const scroll = tree.getByTestId("scroll");
    const row = tree.getByTestId("last");
    act(() => store.setState({ request: { key: "last", complete: false } }));
    await waitFor(() => expect(store.getState().request?.complete).toBe(true));
    const overlap = 64;
    tree.rerender(list(overlap));
    await waitFor(() => {
      const viewport = scroll.getBoundingClientRect();
      const target = row.getBoundingClientRect();
      expect(target.top).toBeGreaterThanOrEqual(viewport.top);
      expect(target.bottom).toBeLessThanOrEqual(viewport.bottom - overlap + 1);
    });
  },
);
