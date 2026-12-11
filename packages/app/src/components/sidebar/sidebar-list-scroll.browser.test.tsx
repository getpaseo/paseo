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
const beforeRow = { height: 110 };

function Row({ id }: { id: string }) {
  const reveal = useSidebarRevealRow(id);
  return <View {...reveal} testID={id} style={rowStyle} />;
}

afterEach(() => {
  cleanup();
  useSidebarJump.setState({ pending: null });
});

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

it.each([
  { offset: 650, expected: 800 }, // Clipped at the bottom.
  { offset: 810, expected: 800 }, // Clipped at the top.
  { offset: 720, expected: 720 }, // Already fully visible.
])("reveals a project from offset $offset at $expected", async ({ offset, expected }) => {
  const store = createSidebarRowRevealStore();
  const tree = render(
    <View style={containerStyle}>
      <SidebarRowRevealContext.Provider value={store}>
        <SidebarListScroll testID="scroll">
          <View style={gapStyle} />
          <Row id="project:target" />
          <View style={gapStyle} />
        </SidebarListScroll>
      </SidebarRowRevealContext.Provider>
    </View>,
  );
  const scroll = tree.getByTestId("scroll");
  scroll.scrollTop = offset;
  act(() => store.setState({ request: { key: "project:target", complete: false } }));
  await waitFor(() => expect(store.getState().request?.complete).toBe(true));
  expect(scroll.scrollTop).toBe(expected);
});

it.each([0, 64])(
  "top-aligns the final row with an initial Archived overlap of %i",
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
    const expectTopAligned = () =>
      expect(
        Math.abs(row.getBoundingClientRect().top - scroll.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(1);
    await waitFor(expectTopAligned);
    const overlap = 64;
    tree.rerender(list(overlap));
    await waitFor(() => {
      const viewport = scroll.getBoundingClientRect();
      const target = row.getBoundingClientRect();
      expectTopAligned();
      expect(target.bottom).toBeLessThanOrEqual(viewport.bottom - overlap + 1);
    });
  },
);

it("keeps the live list still when Archived opens after a completed jump", async () => {
  const store = createSidebarRowRevealStore();
  const list = (overlap: number) => (
    <View style={containerStyle}>
      <SidebarListExtentProvider bottomOverlap={overlap}>
        <SidebarRowRevealContext.Provider value={store}>
          <SidebarListScroll testID="scroll">
            <View style={beforeRow} />
            <Row id="target" />
          </SidebarListScroll>
        </SidebarRowRevealContext.Provider>
      </SidebarListExtentProvider>
    </View>
  );
  const tree = render(list(0));
  const scroll = tree.getByTestId("scroll");
  act(() => store.setState({ request: { key: "target", complete: false } }));
  await waitFor(() => expect(store.getState().request?.complete).toBe(true));
  tree.rerender(list(64));
  await waitFor(() => expect(scroll.scrollHeight).toBe(beforeRow.height + rowStyle.height + 64));
  await act(async () => {
    await new Promise(requestAnimationFrame);
  });
  expect(scroll.scrollTop).toBe(0);

  // A new jump still respects the overlay's current occlusion.
  act(() => store.setState({ request: { key: "target", complete: false } }));
  await waitFor(() => expect(scroll.scrollTop).toBe(beforeRow.height));
});

it("holds the live scroll offset on Archived close and reclaims its clearance on return", async () => {
  const list = (overlap: number) => (
    <View style={containerStyle}>
      <SidebarListExtentProvider bottomOverlap={overlap}>
        <SidebarListScroll testID="scroll">
          <View style={gapStyle} />
        </SidebarListScroll>
      </SidebarListExtentProvider>
    </View>
  );
  const tree = render(list(64));
  const scroll = tree.getByTestId("scroll");
  const naturalMax = gapStyle.height - containerStyle.height;
  scroll.scrollTop = naturalMax + 64;
  tree.rerender(list(0));
  await act(async () => {
    await new Promise(requestAnimationFrame);
  });
  expect(scroll.scrollTop).toBe(naturalMax + 64);
  scroll.scrollTop = naturalMax - 10;
  await waitFor(() => expect(scroll.scrollHeight - scroll.clientHeight).toBe(naturalMax));
  expect(scroll.scrollTop).toBe(naturalMax - 10);
});

it("top-aligns a clipped peek even if expanding remounts it fully inside the viewport", async () => {
  const store = createSidebarRowRevealStore();
  const key = "workspace:peek";
  const list = (expanded: boolean) => (
    <View style={containerStyle}>
      <SidebarRowRevealContext.Provider value={store}>
        <SidebarListScroll testID="scroll">
          {expanded ? <View style={beforeRow} /> : null}
          <Row key={expanded ? "expanded" : "peek"} id={key} />
          <View style={gapStyle} />
        </SidebarListScroll>
      </SidebarRowRevealContext.Provider>
    </View>
  );
  const tree = render(list(false));
  const scroll = tree.getByTestId("scroll");
  scroll.scrollTop = 60;
  const expand = vi
    .fn()
    .mockImplementationOnce(() => {
      tree.rerender(list(true));
      scroll.scrollTop = 60;
      const row = tree.getByTestId(key).getBoundingClientRect();
      const viewport = scroll.getBoundingClientRect();
      expect(row.top).toBeGreaterThan(viewport.top);
      expect(row.bottom).toBeLessThan(viewport.bottom);
      return true;
    })
    .mockReturnValue(false);
  act(() => store.setState({ request: { key, complete: false, expandIfClipped: expand } }));
  await waitFor(() => expect(store.getState().request?.complete).toBe(true));
  expect(expand).toHaveBeenCalled();
  expect(scroll.scrollTop).toBe(beforeRow.height);
});

it.each(["workspace", "project"] as const)(
  "retries an unmeasured %s jump after reopening",
  async (kind) => {
    const store = createSidebarRowRevealStore();
    const jump = { kind, key: "last" };
    const key = kind + ":last";
    const tree = render(
      <View style={containerStyle}>
        <SidebarRowRevealContext.Provider value={store}>
          <SidebarListScroll testID="scroll">
            <View style={gapStyle} />
            <Row id={key} />
          </SidebarListScroll>
        </SidebarRowRevealContext.Provider>
      </View>,
    );
    const placement = {
      groupMode: "project" as const,
      visibleWorkspaceKey: "last",
      projectKey: "last",
    };
    act(() => {
      useSidebarJump.setState({ pending: jump });
      if (kind === "project") {
        expect(takeSidebarJump(jump, store, { ...placement, projectKey: undefined })).toBe(false);
        expect(store.getState().request).toBeNull();
      }
      expect(takeSidebarJump(jump, store, placement)).toBe(true);
      store.setState({ request: null }); // Drawer closes before the scheduled measurement.
    });
    expect(useSidebarJump.getState().pending).toBe(jump);
    expect(tree.getByTestId("scroll").scrollTop).toBe(0);
    act(() => {
      takeSidebarJump(jump, store, placement);
    });
    await waitFor(() => expect(useSidebarJump.getState().pending).toBeNull());
    const scroll = tree.getByTestId("scroll");
    expect(scroll.scrollTop).toBe(gapStyle.height);
    const naturalMax = gapStyle.height + rowStyle.height - containerStyle.height;
    scroll.scrollTop = naturalMax + 10;
    await waitFor(() => expect(scroll.scrollTop).toBe(naturalMax + 10));
    scroll.scrollTop = naturalMax - 10;
    await waitFor(() => expect(scroll.scrollHeight - scroll.clientHeight).toBe(naturalMax));
    expect(scroll.scrollTop).toBe(naturalMax - 10);
  },
);

it.each([true, false])(
  "measures the selected peek before unfolding its section (visible: %s)",
  async (visible) => {
    const store = createSidebarRowRevealStore();
    const expand = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const tree = render(
      <View style={containerStyle}>
        <SidebarRowRevealContext.Provider value={store}>
          <SidebarListScroll testID="scroll">
            <View style={visible ? beforeRow : gapStyle} />
            <Row id="workspace:peek" />
            <View style={gapStyle} />
          </SidebarListScroll>
        </SidebarRowRevealContext.Provider>
      </View>,
    );
    const pending = { kind: "workspace" as const, key: "peek" };
    act(() => {
      useSidebarJump.setState({ pending });
      takeSidebarJump(pending, store, {
        groupMode: "project",
        visibleWorkspaceKey: "peek",
        expandIfClipped: expand,
      });
    });
    await waitFor(() => expect(useSidebarJump.getState().pending).toBeNull());
    expect(expand).toHaveBeenCalledTimes(visible ? 0 : 2);
    expect(tree.getByTestId("scroll").scrollTop).toBe(visible ? 0 : gapStyle.height);
  },
);
