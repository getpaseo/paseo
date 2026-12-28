import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function parseTsx(relativePath: string): ts.SourceFile {
  return ts.createSourceFile(
    relativePath,
    readFileSync(new URL(relativePath, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

function collectJsxOpeningElements(
  source: ts.SourceFile,
  tagName: string,
): ts.JsxOpeningLikeElement[] {
  const matches: ts.JsxOpeningLikeElement[] = [];
  function visit(node: ts.Node) {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText(source) === tagName
    ) {
      matches.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return matches;
}

function containsIdentifierNamed(node: ts.Node, name: string): boolean {
  let found = false;
  function visit(current: ts.Node) {
    if (found) return;
    if (ts.isIdentifier(current) && current.text === name) {
      found = true;
      return;
    }
    ts.forEachChild(current, visit);
  }
  visit(node);
  return found;
}

function getJsxAttributeExpression(
  source: ts.SourceFile,
  element: ts.JsxOpeningLikeElement,
  attributeName: string,
): string | null {
  for (const prop of element.attributes.properties) {
    if (
      ts.isJsxAttribute(prop) &&
      prop.name.getText(source) === attributeName &&
      prop.initializer &&
      ts.isJsxExpression(prop.initializer)
    ) {
      return prop.initializer.expression?.getText(source) ?? null;
    }
  }
  return null;
}

// This is a gesture-arbitration contract against the production native JSX, not a simulated
// native mount. Native RNGH / UIScrollView / ReactScrollView touch arbitration runs on device.
describe("sidebar native scroll gesture exclusivity", () => {
  it("does not register simultaneousHandlers on ContentDragFlatList in SidebarListScroll", () => {
    const source = parseTsx("./sidebar-list-scroll.tsx");
    const containers = collectJsxOpeningElements(source, "ContentDragFlatList");

    expect(containers).toHaveLength(1);
    for (const container of containers) {
      expect(
        containsIdentifierNamed(container.attributes, "simultaneousHandlers"),
        "ContentDragFlatList must not pass simultaneousHandlers to the native scroll view",
      ).toBe(false);
    }
    expect(
      containsIdentifierNamed(source, "simultaneousHandlers"),
      "sidebar-list-scroll.tsx must not configure simultaneousHandlers for the scroll container",
    ).toBe(false);
  });

  it("does not register simultaneousHandlers on GHScrollView in SidebarNavScroll", () => {
    const source = parseTsx("../left-sidebar.tsx");
    const scrollViews = collectJsxOpeningElements(source, "GHScrollView");

    expect(scrollViews).toHaveLength(1);
    for (const scrollView of scrollViews) {
      expect(
        containsIdentifierNamed(scrollView.attributes, "simultaneousHandlers"),
        "SidebarNavScroll's GHScrollView must not pass simultaneousHandlers to the native scroll view",
      ).toBe(false);
    }
    expect(
      containsIdentifierNamed(source, "simultaneousHandlers"),
      "left-sidebar.tsx must not configure simultaneousHandlers for SidebarNavScroll",
    ).toBe(false);
  });

  it("keeps simultaneousGestureRef and retainedGestureHost coordination intact on sidebar SortableLists", () => {
    const leftSidebar = parseTsx("../left-sidebar.tsx");
    const workspaceBodies = collectJsxOpeningElements(leftSidebar, "SidebarWorkspaceBody");
    expect(workspaceBodies).toHaveLength(1);
    expect(getJsxAttributeExpression(leftSidebar, workspaceBodies[0], "parentGestureRef")).toBe(
      "closeGestureRef",
    );

    const dragSequence = parseTsx("./workspaces/internal/sidebar-drag-sequence.tsx");
    const sortableLists = collectJsxOpeningElements(dragSequence, "SortableList");
    // Single drag adapter used for pins, manual workspace children, and whole projects.
    expect(sortableLists).toHaveLength(1);
    expect(
      getJsxAttributeExpression(dragSequence, sortableLists[0], "simultaneousGestureRef"),
    ).toBe("parentGestureRef");
    expect(containsIdentifierNamed(sortableLists[0].attributes, "retainedGestureHost")).toBe(true);

    const sortableListSource = parseTsx("../../dnd/internal/sortable-list.tsx");
    const dragGroups = collectJsxOpeningElements(sortableListSource, "PointerDragGroup");
    expect(dragGroups).toHaveLength(1);
    expect(
      getJsxAttributeExpression(sortableListSource, dragGroups[0], "simultaneousGestureRef"),
    ).toBe("simultaneousGestureRef");
    expect(
      getJsxAttributeExpression(sortableListSource, dragGroups[0], "retainedGestureHost"),
    ).toBe("retainedGestureHost");
  });
});
