import { describe, expect, it } from "vitest";
import { installPlainViewCreation } from "./install";
import type { FabricUIManager } from "./plain-views";

type FakeNode = Parameters<FabricUIManager["createNode"]>;

/** Queues like React Native does: on create, never on clone. Any prop may give a plain view a reason. */
function fakeRuntime() {
  const queued: number[] = [];
  const manager: FabricUIManager = {
    createNode(...node): FakeNode {
      const [tag, viewName, , props] = node;
      if (viewName !== "RCTView" || props) queued.push(tag);
      return node;
    },
    cloneNodeWithNewProps(node, newProps): FakeNode {
      const [tag, viewName, rootTag, props, fiber] = node as FakeNode;
      return [tag, viewName, rootTag, { ...props, ...newProps }, fiber];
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
  it("keeps a plain view out of the queue and changes nothing else about it", () => {
    const { queued, scope } = fakeRuntime();
    const fiber = {};
    const props = { backgroundColor: 1, testID: "a" };
    const node = loadRendererFrom(scope)(2, "RCTView", 1, props, fiber) as FakeNode;
    expect(queued).toEqual([]);
    expect(node).toEqual([2, "RCTView", 1, props, fiber]);
    expect(node[4]).toBe(fiber);
  });

  it("leaves every other component as it is, queued", () => {
    const { queued, scope } = fakeRuntime();
    const fiber = {};
    const props = { color: 1 };
    const node = loadRendererFrom(scope)(4, "RCTText", 1, props, fiber) as FakeNode;
    expect(queued).toEqual([4]);
    expect(node).toEqual([4, "RCTText", 1, props, fiber]);
    expect(node[4]).toBe(fiber);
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
