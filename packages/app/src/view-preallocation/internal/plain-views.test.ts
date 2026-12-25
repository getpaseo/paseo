import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { installPlainViewCreation } from "./install";
import type { FabricUIManager } from "./plain-views";

type Props = Readonly<Record<string, unknown>>;
interface FakeNode {
  viewName: string;
  props: Props;
}

/** Queues like React Native does: on create, when the view already has a reason. Never on clone. */
function fakeRuntime() {
  const queued: number[] = [];
  const manager: FabricUIManager = {
    createNode(tag, viewName, _rootTag, props): FakeNode {
      if (viewName !== "RCTView" || props?.backgroundColor) queued.push(tag);
      return { viewName, props: { ...props } };
    },
    cloneNodeWithNewProps(node, props): FakeNode {
      const source = node as FakeNode;
      return { ...source, props: { ...source.props, ...props } };
    },
  };
  return {
    queued,
    scope: { nativeFabricUIManager: manager as FabricUIManager | undefined },
    manager,
  };
}

function loadRendererFrom(scope: { nativeFabricUIManager?: FabricUIManager }) {
  const renderer: { createNode?: FabricUIManager["createNode"] } = {};
  installPlainViewCreation(scope, () => {
    renderer.createNode = scope.nativeFabricUIManager?.createNode;
  });
  if (!renderer.createNode) throw new Error("the fake renderer took nothing");
  return renderer.createNode;
}

function loadNothing() {}

describe("plain view creation", () => {
  it("keeps a plain view out of the queue and gives it its props", () => {
    const { queued, scope } = fakeRuntime();
    const node = loadRendererFrom(scope)(2, "RCTView", 1, { backgroundColor: 1, testID: "a" }, {});
    expect(queued).toEqual([]);
    expect(node).toEqual({ viewName: "RCTView", props: { backgroundColor: 1, testID: "a" } });
  });

  it("leaves every other component queued", () => {
    const { queued, scope } = fakeRuntime();
    loadRendererFrom(scope)(4, "RCTText", 1, { color: 1 }, {});
    expect(queued).toEqual([4]);
  });

  it("puts the real manager back once the renderer has loaded, even if loading fails", () => {
    const { scope, manager } = fakeRuntime();
    loadRendererFrom(scope);
    expect(scope.nativeFabricUIManager).toBe(manager);
    const failing = () => {
      throw new Error("load failed");
    };
    expect(() => installPlainViewCreation(scope, failing)).toThrow("load failed");
    expect(scope.nativeFabricUIManager).toBe(manager);
  });

  it("throws when the renderer was already loaded or no longer takes createNode", () => {
    const { scope } = fakeRuntime();
    expect(() => installPlainViewCreation(scope, loadNothing)).toThrow("did not take createNode");
  });

  it("throws when the manager has another name", () => {
    expect(() => installPlainViewCreation({}, loadNothing)).toThrow("nativeFabricUIManager");
  });
});

it("loads right after the polyfills, before the app entry loads React Native's renderer", () => {
  const entry = ts.createSourceFile(
    "index.ts",
    readFileSync(new URL("../../../index.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
  );
  const imports = entry.statements.filter(ts.isImportDeclaration);
  expect(imports.slice(0, 2).map((statement) => statement.moduleSpecifier.getText(entry))).toEqual([
    '"./src/polyfills/install-early"',
    '"./src/view-preallocation"',
  ]);
});
