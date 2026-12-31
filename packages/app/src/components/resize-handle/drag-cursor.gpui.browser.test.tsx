import { PortalProvider } from "@gorhom/portal";
import { cleanup, render } from "@testing-library/react";
import { View } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { DragCursor, type ResizeDragCursor } from "./drag-cursor.gpui";

afterEach(cleanup);

interface SceneProps {
  showHandle: boolean;
  dragging: boolean;
  cursor: ResizeDragCursor;
}

function Scene({ showHandle, dragging, cursor }: SceneProps) {
  return (
    <PortalProvider shouldAddRootHost={false}>
      <View testID="pane">
        {showHandle ? <DragCursor dragging={dragging} cursor={cursor} /> : null}
      </View>
      <View testID="portal-layer">
        <FloatingPanelPortalHost />
      </View>
    </PortalProvider>
  );
}

describe("DragCursor (GPUI)", () => {
  it("mounts a full-window cursor overlay in the root portal host only while dragging", () => {
    const view = render(<Scene showHandle dragging={false} cursor="col-resize" />);
    expect(view.queryByTestId("resize-drag-cursor")).toBeNull();

    view.rerender(<Scene showHandle dragging cursor="col-resize" />);

    const overlay = view.getByTestId("resize-drag-cursor");
    expect(view.getByTestId("portal-layer").contains(overlay)).toBe(true);
    expect(view.getByTestId("pane").contains(overlay)).toBe(false);
    expect(getComputedStyle(overlay).cursor).toBe("col-resize");
    expect(getComputedStyle(overlay).position).toBe("absolute");
    expect(getComputedStyle(overlay).top).toBe("0px");
    expect(getComputedStyle(overlay).right).toBe("0px");
    expect(getComputedStyle(overlay).bottom).toBe("0px");
    expect(getComputedStyle(overlay).left).toBe("0px");

    view.rerender(<Scene showHandle dragging cursor="row-resize" />);
    expect(getComputedStyle(view.getByTestId("resize-drag-cursor")).cursor).toBe("row-resize");

    view.rerender(<Scene showHandle dragging={false} cursor="row-resize" />);
    expect(view.queryByTestId("resize-drag-cursor")).toBeNull();
  });

  it("removes the overlay when the handle unmounts mid-drag while the portal host stays mounted", () => {
    const view = render(<Scene showHandle dragging cursor="col-resize" />);
    expect(view.getByTestId("portal-layer").contains(view.getByTestId("resize-drag-cursor"))).toBe(
      true,
    );

    view.rerender(<Scene showHandle={false} dragging cursor="col-resize" />);

    expect(view.getByTestId("portal-layer")).toBeTruthy();
    expect(view.queryByTestId("resize-drag-cursor")).toBeNull();
  });
});
