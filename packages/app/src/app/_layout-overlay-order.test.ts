import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function parseLayout(): ts.SourceFile {
  const path = "../app/_layout.tsx";
  return ts.createSourceFile(
    path,
    readFileSync(new URL(path, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

function getTagName(node: ts.JsxOpeningLikeElement, source: ts.SourceFile): string {
  return node.tagName.getText(source);
}

function findDirectChildOrder(
  parent: ts.JsxElement,
  source: ts.SourceFile,
): Array<{ label: string; pos: number }> {
  const items: Array<{ label: string; pos: number }> = [];
  for (const child of parent.children) {
    if (ts.isJsxSelfClosingElement(child)) {
      items.push({ label: getTagName(child, source), pos: child.getStart(source) });
    } else if (ts.isJsxElement(child)) {
      items.push({ label: getTagName(child.openingElement, source), pos: child.getStart(source) });
    } else if (ts.isJsxExpression(child) && child.expression) {
      items.push({ label: child.expression.getText(source), pos: child.getStart(source) });
    }
  }
  return items;
}

function findSurfaceJsx(source: ts.SourceFile): ts.JsxElement | null {
  let found: ts.JsxElement | null = null;
  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "surface" &&
      node.initializer
    ) {
      let expr = node.initializer;
      while (ts.isParenthesizedExpression(expr)) {
        expr = expr.expression;
      }
      if (ts.isJsxElement(expr)) {
        found = expr;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

function containsTag(node: ts.Node, targetTag: string, source: ts.SourceFile): boolean {
  let found = false;
  function visit(current: ts.Node) {
    if (found) return;
    if (ts.isJsxSelfClosingElement(current) && getTagName(current, source) === targetTag) {
      found = true;
      return;
    }
    if (ts.isJsxElement(current) && getTagName(current.openingElement, source) === targetTag) {
      found = true;
      return;
    }
    ts.forEachChild(current, visit);
  }
  visit(node);
  return found;
}

describe("Root layout overlay z-order (#13306)", () => {
  it("mounts WindowLayoutActionsHost inside AppContainer surface after workspaceChrome and before overlay hosts", () => {
    const source = parseLayout();

    const hostUsages: Array<{ ancestors: string[] }> = [];
    function findHosts(node: ts.Node, ancestors: string[]) {
      if (
        ts.isJsxSelfClosingElement(node) &&
        getTagName(node, source) === "WindowLayoutActionsHost"
      ) {
        hostUsages.push({ ancestors: [...ancestors] });
      }
      const nextAncestors =
        ts.isFunctionDeclaration(node) && node.name ? [...ancestors, node.name.text] : ancestors;
      ts.forEachChild(node, (child) => findHosts(child, nextAncestors));
    }
    findHosts(source, []);

    expect(hostUsages).toHaveLength(1);
    expect(hostUsages[0].ancestors).toContain("AppContainer");
    expect(hostUsages[0].ancestors).not.toContain("RootOverlayProviders");

    const surface = findSurfaceJsx(source);
    expect(surface).not.toBeNull();
    const surfaceChildren = findDirectChildOrder(surface!, source);
    const workspaceIndex = surfaceChildren.findIndex((item) => item.label === "workspaceChrome");
    const hostIndex = surfaceChildren.findIndex((item) => item.label === "WindowLayoutActionsHost");
    const floatingPanelIndex = surface!.children.findIndex((child) =>
      containsTag(child, "FloatingPanelPortalHost", source),
    );
    const commandCenterIndex = surface!.children.findIndex((child) =>
      containsTag(child, "CommandCenter", source),
    );

    expect(workspaceIndex).toBeGreaterThanOrEqual(0);
    expect(hostIndex).toBeGreaterThan(workspaceIndex);
    const hostChildIndex = surface!.children.findIndex((child) =>
      containsTag(child, "WindowLayoutActionsHost", source),
    );
    expect(floatingPanelIndex).toBeGreaterThan(hostChildIndex);
    expect(commandCenterIndex).toBeGreaterThan(hostChildIndex);
  });
});
