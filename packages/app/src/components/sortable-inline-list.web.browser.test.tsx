import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import { SortableInlineList } from "@/components/sortable-inline-list.web";
import type { SortableInlineItemBounds } from "@/components/sortable-inline-list.types";

const STRIP_STYLE = {
  display: "flex",
  flexDirection: "row",
  width: 200,
  overflowX: "auto",
} as const;
const ITEM_STYLE = { minWidth: 120, maxWidth: 120, flexShrink: 0 } as const;
const CHIP_STYLE = { width: 120, height: 24 } as const;
const extractKey = (id: string) => id;
const renderChip = ({ item }: { item: string }) => <div style={CHIP_STYLE}>{item}</div>;

function renderList(
  data: string[],
  onItemLayout: (id: string, bounds: SortableInlineItemBounds) => void,
) {
  return (
    <DndContext>
      <div style={STRIP_STYLE}>
        <SortableInlineList
          data={data}
          keyExtractor={extractKey}
          onItemLayout={onItemLayout}
          itemStyle={ITEM_STYLE}
          renderItem={renderChip}
        />
      </div>
    </DndContext>
  );
}

describe("SortableInlineList (web)", () => {
  it("reports updated parent-relative x coordinates after reordering equal-width items", async () => {
    const reported = new Map<string, SortableInlineItemBounds>();
    const onItemLayout = (id: string, bounds: SortableInlineItemBounds) => {
      reported.set(id, bounds);
    };

    const view = await render(renderList(["a", "b"], onItemLayout));
    expect(reported.get("a")).toEqual({ x: 0, width: 120 });
    expect(reported.get("b")).toEqual({ x: 120, width: 120 });

    await view.rerender(renderList(["b", "a"], onItemLayout));
    expect(reported.get("b")).toEqual({ x: 0, width: 120 });
    expect(reported.get("a")).toEqual({ x: 120, width: 120 });
  });
});
