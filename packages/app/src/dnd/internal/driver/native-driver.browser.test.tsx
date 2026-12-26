import React, { act, useMemo, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { useSharedValue } from "react-native-reanimated";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BottomSheetScope,
  useAttachSheetContentDrag,
  type SheetContentDragGesture,
} from "@/components/ui/bottom-sheet-scope";
import { withContentDrag } from "@/components/ui/content-drag";
import type { DragAxis, DragPayload } from "../../types";
import { createDragSession, type DragSession } from "../session";
import {
  PointerDragGroup,
  PointerDragHandle,
  PointerDriverHost,
  REQUIRES_TRANSFORM_HOST_EPOCH_RESET,
} from "./pointer-driver.native";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const ITEM_1: DragPayload = { kind: "sortable-item", groupId: "g", itemId: "r1", index: 0 };
const ITEM_2: DragPayload = { kind: "sortable-item", groupId: "g", itemId: "r2", index: 1 };

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function FakeSheetScroll({
  scrollEnabled,
  children,
}: {
  scrollEnabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <div data-testid="sheet-scroll" data-scroll-enabled={String(scrollEnabled)}>
      {children}
    </div>
  );
}

const SheetScroll = withContentDrag(FakeSheetScroll, useAttachSheetContentDrag);

interface HarnessProps {
  axis?: DragAxis;
  disabled?: boolean;
  withSimultaneous?: boolean;
  session: DragSession;
  attachLog: Array<{ action: "attach" | "detach"; ref: SheetContentDragGesture }>;
}

function SheetGroupHarness({
  axis = "vertical",
  disabled = false,
  withSimultaneous = false,
  session,
  attachLog,
}: HarnessProps) {
  const overlayX = useSharedValue(0);
  const overlayY = useSharedValue(0);
  const simultaneousRef = useRef<GestureType | undefined>(undefined);
  const attachContentDrag = React.useCallback(
    (ref: SheetContentDragGesture) => {
      attachLog.push({ action: "attach", ref });
      return () => {
        attachLog.push({ action: "detach", ref });
      };
    },
    [attachLog],
  );
  const source1 = useMemo(
    () => ({ id: "r1", payload: ITEM_1, disabled: false, handleOnly: false, axis }),
    [axis],
  );
  const source2 = useMemo(
    () => ({ id: "r2", payload: ITEM_2, disabled: false, handleOnly: true, axis }),
    [axis],
  );

  return (
    <BottomSheetScope attachContentDrag={attachContentDrag}>
      <SheetScroll>
        <PointerDragGroup
          axis={axis}
          disabled={disabled}
          simultaneousGestureRef={withSimultaneous ? simultaneousRef : undefined}
        >
          <View testID="list-root">
            <PointerDriverHost
              source={source1}
              isDragging={false}
              session={session}
              overlayX={overlayX}
              overlayY={overlayY}
              testID="row-1"
            >
              <PointerDragHandle accessibilityLabel="Reorder row 1" testID="handle-1">
                <View />
              </PointerDragHandle>
            </PointerDriverHost>
            <PointerDriverHost
              source={source2}
              isDragging={false}
              session={session}
              overlayX={overlayX}
              overlayY={overlayY}
              testID="row-2"
            >
              <PointerDragHandle accessibilityLabel="Reorder row 2" testID="handle-2">
                <View />
              </PointerDragHandle>
            </PointerDriverHost>
          </View>
        </PointerDragGroup>
      </SheetScroll>
    </BottomSheetScope>
  );
}

function lastAttachedRef(
  log: Array<{ action: "attach" | "detach"; ref: SheetContentDragGesture }>,
): SheetContentDragGesture | undefined {
  for (let i = log.length - 1; i >= 0; i -= 1) {
    if (log[i]?.action === "attach") return log[i]?.ref;
  }
  return undefined;
}

describe("PointerDragGroup native driver mount", () => {
  it("attaches one sheet pan gesture across multiple rows, avoids an extra layout box, and rebinds with live handlerTag on recreation", () => {
    expect(REQUIRES_TRANSFORM_HOST_EPOCH_RESET).toBe(true);
    const session = createDragSession();
    const attachLog: Array<{ action: "attach" | "detach"; ref: SheetContentDragGesture }> = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(<SheetGroupHarness session={session} attachLog={attachLog} />);
    });

    // Two descendant PointerDriverHost rows share ONE sheet attachment (not two).
    const attachCount = attachLog.filter((e) => e.action === "attach").length;
    const detachCount = attachLog.filter((e) => e.action === "detach").length;
    expect(attachCount - detachCount).toBe(1);
    const initialRef = lastAttachedRef(attachLog);
    expect(initialRef?.current).toBeDefined();
    expect(initialRef?.current?.handlerTag).toBeGreaterThan(0);

    // No extra React Native View box sits between sheet-scroll and single-element list-root.
    const scrollEl = document.querySelector('[data-testid="sheet-scroll"]');
    const listRoot = document.querySelector('[data-testid="list-root"]');
    expect(scrollEl?.getAttribute("data-scroll-enabled")).toBe("true");
    expect(listRoot).not.toBeNull();
    let cur = listRoot?.parentElement ?? null;
    while (cur && cur !== scrollEl) {
      expect(getComputedStyle(cur).display).toBe("contents");
      cur = cur.parentElement;
    }
    expect(cur).toBe(scrollEl);

    // Adding a simultaneousGestureRef recreates the pan gesture and re-attaches a fresh ref with a live handlerTag.
    act(() => {
      root?.render(<SheetGroupHarness session={session} withSimultaneous attachLog={attachLog} />);
    });
    const afterSimRef = lastAttachedRef(attachLog);
    expect(afterSimRef?.current).toBeDefined();
    expect(afterSimRef?.current?.handlerTag).toBeGreaterThan(0);
    expect(afterSimRef).not.toBe(initialRef);
    expect(attachLog.some((e) => e.action === "detach" && e.ref === initialRef)).toBe(true);

    // Disabling detaches the sheet gesture; re-enabling attaches a fresh ref with a live handlerTag.
    act(() => {
      root?.render(
        <SheetGroupHarness session={session} disabled withSimultaneous attachLog={attachLog} />,
      );
    });
    expect(attachLog.some((e) => e.action === "detach" && e.ref === afterSimRef)).toBe(true);
    const netWhileDisabled =
      attachLog.filter((e) => e.action === "attach").length -
      attachLog.filter((e) => e.action === "detach").length;
    expect(netWhileDisabled).toBe(0);

    act(() => {
      root?.render(<SheetGroupHarness session={session} withSimultaneous attachLog={attachLog} />);
    });
    const reenabledRef = lastAttachedRef(attachLog);
    expect(reenabledRef?.current).toBeDefined();
    expect(reenabledRef?.current?.handlerTag).toBeGreaterThan(0);
    expect(reenabledRef).not.toBe(afterSimRef);
  });
});
