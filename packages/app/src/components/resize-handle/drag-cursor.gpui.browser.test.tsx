import { PortalProvider } from "@gorhom/portal";
import { cleanup, render } from "@testing-library/react";
import { View } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { DragCursor } from "./drag-cursor.gpui";

afterEach(cleanup);

function renderDragCursor(dragging: boolean, cursor: "col-resize" | "row-resize") {
  return render(
    <PortalProvider shouldAddRootHost={false}>
      <View testID="pane">
        <DragCursor dragging={dragging} cursor={cursor} />
      </View>
      <View testID="portal-layer">
        <FloatingPanelPortalHost />
      </View>
    </PortalProvider>,
  );
}

describe("DragCursor (GPUI)", () => {
  it("mounts a full-window cursor overlay in the root portal host only while dragging", () => {
    const view = renderDragCursor(false, "col-resize");
    expect(view.queryByTestId("resize-drag-cursor")).toBeNull();

    view.rerender(
      <PortalProvider shouldAddRootHost={false}>
        <View testID="pane">
          <DragCursor dragging cursor="col-resize" />
        </View>
        <View testID="portal-layer">
          <FloatingPanelPortalHost />
        </View>
      </PortalProvider>,
    );

    const overlay = view.getByTestId("resize-drag-cursor");
    expect(view.getByTestId("portal-layer").contains(overlay)).toBe(true);
    expect(view.getByTestId("pane").contains(overlay)).toBe(false);
    expect(getComputedStyle(overlay).cursor).toBe("col-resize");
    expect(getComputedStyle(overlay).position).toBe("absolute");
    expect(getComputedStyle(overlay).top).toBe("0px");
    expect(getComputedStyle(overlay).right).toBe("0px");
    expect(getComputedStyle(overlay).bottom).toBe("0px");
    expect(getComputedStyle(overlay).left).toBe("0px");

    view.rerender(
      <PortalProvider shouldAddRootHost={false}>
        <View testID="pane">
          <DragCursor dragging cursor="row-resize" />
        </View>
        <View testID="portal-layer">
          <FloatingPanelPortalHost />
        </View>
      </PortalProvider>,
    );
    expect(getComputedStyle(view.getByTestId("resize-drag-cursor")).cursor).toBe("row-resize");

    view.rerender(
      <PortalProvider shouldAddRootHost={false}>
        <View testID="pane">
          <DragCursor dragging={false} cursor="row-resize" />
        </View>
        <View testID="portal-layer">
          <FloatingPanelPortalHost />
        </View>
      </PortalProvider>,
    );
    expect(view.queryByTestId("resize-drag-cursor")).toBeNull();
  });

  it("removes the overlay when unmounted mid-drag", () => {
    const view = renderDragCursor(true, "col-resize");
    expect(view.getByTestId("resize-drag-cursor")).toBeTruthy();

    view.unmount();

    expect(document.querySelector('[data-testid="resize-drag-cursor"]')).toBeNull();
  });
});
