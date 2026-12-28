import React, { act, forwardRef, useLayoutEffect, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ScrollView,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
} from "react-native";
import { createAnimatedComponent } from "react-native-reanimated";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { buildDiffDocumentModel } from "./model";
import { createTestDiffModelInput } from "./testing";
import type { DiffDocumentModel, DiffScrollState } from "./types";
import { useNativeScroll } from "./use-native-scroll";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let beginDrag: ScrollViewProps["onScrollBeginDrag"];

/** The browser `ScrollView` never reports a drag, so tests call the handler it was given. */
const DraggableScrollView = forwardRef<ScrollView, ScrollViewProps>(
  function DraggableScrollView(props, ref) {
    beginDrag = props.onScrollBeginDrag;
    return <ScrollView {...props} ref={ref} />;
  },
);
const AnimatedScrollView = createAnimatedComponent(DraggableScrollView);
const VIEWPORT_HEIGHT = 400;
const SCROLL_STYLE = { height: VIEWPORT_HEIGHT };
const MONOSPACE = { measure: (text: string) => text.length * 7 };

function addedFile(path: string, lineCount: number): ParsedDiffFile {
  const lines = Array.from({ length: lineCount }, (_, index) => ({
    type: "add" as const,
    content: `const line${index} = ${index};`,
  }));
  return {
    path,
    isNew: true,
    isDeleted: false,
    additions: lineCount,
    deletions: 0,
    hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: lineCount, lines }],
  };
}

function modelOf(...files: ParsedDiffFile[]): DiffDocumentModel {
  return buildDiffDocumentModel(createTestDiffModelInput(files, MONOSPACE));
}

let host: HTMLDivElement;
let root: Root;
let scroll: ReturnType<typeof useNativeScroll>;

/**
 * Android mounts content after it runs the commands of the same frame, so the model a commit lays
 * out and the height the scroll view can scroll through are separate inputs.
 */
function Diff({
  model,
  mountedHeight,
  scrollStateRef,
}: {
  model: DiffDocumentModel;
  mountedHeight: number;
  scrollStateRef: { current: DiffScrollState };
}) {
  const scrollRef = useRef<ScrollView>(null);
  scroll = useNativeScroll({ scrollRef, scrollStateRef });
  const { layOut, onScroll, onContentSizeChange } = scroll;
  const contentStyle = useMemo(() => ({ height: mountedHeight }), [mountedHeight]);
  useLayoutEffect(() => {
    layOut({ model, viewportHeight: VIEWPORT_HEIGHT, contentInsetBottom: 0 });
  }, [layOut, model]);
  return (
    <AnimatedScrollView
      ref={scrollRef}
      style={SCROLL_STYLE}
      onScroll={onScroll}
      onContentSizeChange={onContentSizeChange}
      scrollEventThrottle={16}
      testID="scroll"
    >
      <View style={contentStyle} />
    </AnimatedScrollView>
  );
}

function render(props: React.ComponentProps<typeof Diff>) {
  return act(async () => root.render(<Diff {...props} />));
}

function nativeScroller(): HTMLElement {
  const scroller = host.querySelector<HTMLElement>('[data-testid="scroll"]');
  if (!scroller) throw new Error("Expected the scroll view");
  return scroller;
}

function startDrag() {
  if (!beginDrag) throw new Error("Expected the scroll view to listen for drags");
  const { scrollLeft, scrollTop } = nativeScroller();
  const nativeEvent = { contentOffset: { x: scrollLeft, y: scrollTop } };
  beginDrag({ nativeEvent } as NativeSyntheticEvent<NativeScrollEvent>);
}

function savedAt(verticalOffset: number): { current: DiffScrollState } {
  return { current: { verticalOffset, horizontalOffsets: {} } };
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("useNativeScroll", () => {
  it("reports where the scroll view is until its content is tall enough to restore", async () => {
    const model = modelOf(addedFile("a.ts", 200));
    const scrollStateRef = savedAt(900);

    await render({ model, mountedHeight: VIEWPORT_HEIGHT, scrollStateRef });
    expect(nativeScroller().scrollTop).toBe(0);
    expect(scroll.scrollTop.value).toBe(0);

    await render({ model, mountedHeight: model.height, scrollStateRef });
    await expect.poll(() => nativeScroller().scrollTop).toBe(900);
    await expect.poll(() => scroll.scrollTop.value).toBe(900);
  });

  it("restores to the end of a diff that got shorter", async () => {
    const model = modelOf(addedFile("a.ts", 40));
    const end = model.height - VIEWPORT_HEIGHT;

    await render({ model, mountedHeight: VIEWPORT_HEIGHT, scrollStateRef: savedAt(9000) });
    await render({ model, mountedHeight: model.height, scrollStateRef: savedAt(9000) });

    await expect.poll(() => nativeScroller().scrollTop).toBe(end);
    await expect.poll(() => scroll.scrollTop.value).toBe(end);
  });

  it("follows the visible line once content grown above it has mounted", async () => {
    const before = modelOf(addedFile("a.ts", 10), addedFile("b.ts", 40));
    const after = modelOf(addedFile("a.ts", 110), addedFile("b.ts", 40));
    const scrollStateRef = savedAt(0);
    await render({ model: before, mountedHeight: before.height, scrollStateRef });
    const end = before.height - VIEWPORT_HEIGHT;
    nativeScroller().scrollTop = end;
    await expect.poll(() => scroll.scrollTop.value).toBe(end);

    await render({ model: after, mountedHeight: before.height, scrollStateRef });
    expect(scroll.scrollTop.value).toBe(nativeScroller().scrollTop);

    await render({ model: after, mountedHeight: after.height, scrollStateRef });
    const grownBy = after.height - before.height;
    await expect.poll(() => nativeScroller().scrollTop).toBe(end + grownBy);
    await expect.poll(() => scroll.scrollTop.value).toBe(end + grownBy);
  });

  it("leaves the scroll to a drag that begins before the restore", async () => {
    const model = modelOf(addedFile("a.ts", 200));
    const scrollStateRef = savedAt(900);
    await render({ model, mountedHeight: VIEWPORT_HEIGHT, scrollStateRef });

    expect(scroll.readDrawnTop()).toBe(900);

    act(() => startDrag());
    expect(scroll.readDrawnTop()).toBe(0);

    await render({ model, mountedHeight: model.height, scrollStateRef });
    nativeScroller().scrollTop = 40;
    await expect.poll(() => scroll.scrollTop.value).toBe(40);
    await act(async () => root.render(null));

    expect(scrollStateRef.current.verticalOffset).toBe(40);
  });

  it("saves the offset on unmount, and the unfinished restore when there is one", async () => {
    const model = modelOf(addedFile("a.ts", 200));
    const scrolled = savedAt(0);
    await render({ model, mountedHeight: model.height, scrollStateRef: scrolled });
    nativeScroller().scrollTop = 700;
    await expect.poll(() => scroll.scrollTop.value).toBe(700);
    await act(async () => root.render(null));
    expect(scrolled.current.verticalOffset).toBe(700);

    const unfinished = savedAt(900);
    await render({ model, mountedHeight: VIEWPORT_HEIGHT, scrollStateRef: unfinished });
    await act(async () => root.render(null));
    expect(unfinished.current.verticalOffset).toBe(900);
  });
});
