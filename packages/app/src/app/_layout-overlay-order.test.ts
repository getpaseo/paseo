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

describe("Root layout overlay z-order (#13306)", () => {
  it("mounts WindowLayoutActionsHost right after workspaceChrome and before every overlay host", () => {
    const source = parseLayout();

    const hostUsages: Array<{ pos: number; ancestors: string[] }> = [];
    function findHosts(node: ts.Node, ancestors: string[]) {
      if (
        ts.isJsxSelfClosingElement(node) &&
        getTagName(node, source) === "WindowLayoutActionsHost"
      ) {
        hostUsages.push({ pos: node.getStart(source), ancestors: [...ancestors] });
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
    expect(workspaceIndex).toBeGreaterThanOrEqual(0);
    expect(hostIndex).toBe(workspaceIndex + 1);

    const hostPos = hostUsages[0].pos;
    const overlayPositions: Record<string, number> = {};
    function findOverlays(node: ts.Node) {
      if (ts.isJsxSelfClosingElement(node)) {
        const name = getTagName(node, source);
        if (name === "FloatingPanelPortalHost" || name === "CommandCenter") {
          overlayPositions[name] = node.getStart(source);
        }
      }
      ts.forEachChild(node, findOverlays);
    }
    findOverlays(source);

    expect(overlayPositions.FloatingPanelPortalHost).toBeGreaterThan(hostPos);
    expect(overlayPositions.CommandCenter).toBeGreaterThan(hostPos);
  });
});
