import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

const SOURCE_FILES = ["ts", "tsx", "js", "jsx", "mjs"].map((kind) => `--include=*.${kind}`);
const NOT_ON_ANDROID = ["web", "electron", "test", "d"].map((kind) => `--exclude=*.${kind}.*`);

function filesUsingDisplayContents(cwd: string, paths: string[]): string[] {
  const pattern = `display["']?: *[^,;}]*["']contents["']`;
  return execFileSync(
    "grep",
    ["-rlE", ...SOURCE_FILES, ...NOT_ON_ANDROID, "-e", pattern, ...paths],
    {
      cwd,
      encoding: "utf8",
    },
  )
    .trim()
    .split("\n")
    .sort();
}

function reactNativeLibraries(packages: string): string[] {
  return readdirSync(packages)
    .flatMap((name) =>
      name.startsWith("@")
        ? readdirSync(join(packages, name)).map((scoped) => `${name}/${scoped}`)
        : [name],
    )
    .filter((name) => /^(@[^/]+\/)?(react-native|expo|list$|bottom-sheet$)/.test(name));
}

/** What the workaround relies on. A React Native upgrade that breaks one of these fails here. */
describe("React Native's source", () => {
  const root = dirname(require.resolve("react-native/package.json"));
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const filesWith = (pattern: string, ...paths: string[]) =>
    execFileSync("grep", ["-rlE", "--include=*.cpp", "--include=*.h", "-e", pattern, ...paths], {
      cwd: root,
      encoding: "utf8",
    })
      .split("\n")
      .filter((file) => file && !file.includes("/tests/"))
      .sort();

  it("queues views only from createNode", () => {
    expect(filesWith("->uiManagerDidCreateShadowNode\\(", "ReactCommon", "ReactAndroid")).toEqual([
      "ReactCommon/react/renderer/uimanager/UIManager.cpp",
    ]);
    const source = read("ReactCommon/react/renderer/uimanager/UIManager.cpp");
    const call = source.indexOf("->uiManagerDidCreateShadowNode(");
    expect(source.lastIndexOf("->uiManagerDidCreateShadowNode(")).toBe(call);
    expect(call).toBeGreaterThan(source.indexOf("UIManager::createNode("));
    expect(call).toBeLessThan(source.indexOf("UIManager::cloneNode("));
  });

  it("queues only views that have an Android view", () => {
    expect(read("ReactAndroid/src/main/jni/react/fabric/FabricMountingManager.cpp")).toMatch(
      /maybePreallocateShadowNode\([^)]*\) \{\s*if \(!shadowNode\.getTraits\(\)\.check\(ShadowNodeTraits::Trait::FormsView\)\) \{\s*return;/,
    );
  });

  it("takes an Android view away from plain views only", () => {
    expect(
      filesWith("unset\\(ShadowNodeTraits::Trait::FormsView\\)", "ReactCommon", "ReactAndroid"),
    ).toEqual(["ReactCommon/react/renderer/components/view/ViewShadowNode.cpp"]);
  });

  // Either flag makes React Native remove other components' Android views too, while they are mounted.
  it.each(["useTraitHiddenOnAndroid", "enableViewCulling"])("leaves %s off", (flag) => {
    const flags = "ReactAndroid/src/main/java/com/facebook/react/internal/featureflags";
    expect(read(`${flags}/ReactNativeFeatureFlagsDefaults.kt`)).toContain(
      `override fun ${flag}(): Boolean = false`,
    );
    for (const release of ["Stable", "Canary", "Experimental"]) {
      const overrides = `${flags}/ReactNativeFeatureFlagsOverrides_RNOSS_${release}_Android.kt`;
      expect(read(overrides)).not.toContain(flag);
    }
  });

  // It takes the Android view away from any component, so switching it on a mounted one is a way
  // past this workaround. Every place below sets it for good; check a new one before adding it.
  it("never switches display: contents on a mounted component", () => {
    const packages = dirname(root);
    // Both are web-only `div`s.
    expect(filesUsingDisplayContents(join(__dirname, "../.."), ["."])).toEqual([
      "./components/markdown/fence/drawing.tsx",
      "./plugins/timeline/view.tsx",
    ]);
    expect(filesUsingDisplayContents(packages, reactNativeLibraries(packages))).toEqual([
      "expo-router/build/link/LinkWithPreview.js",
      "expo-router/build/link/preview/native.js",
      "react-native-reanimated/lib/module/component/SharedTransitionBoundary.js",
      "react-native-reanimated/src/component/SharedTransitionBoundary.tsx",
      "react-native-unistyles/lib/commonjs/core/withUnistyles/withUnistyles.js",
      "react-native-unistyles/lib/module/core/withUnistyles/withUnistyles.js",
      "react-native-unistyles/src/core/withUnistyles/withUnistyles.tsx",
      "react-native/Libraries/Components/LayoutConformance/LayoutConformance.js",
    ]);
  });

  it.each(["dev", "prod", "profiling"])(
    "hands createNode to the %s renderer as it loads",
    (kind) => {
      expect(read(`Libraries/Renderer/implementations/ReactFabric-${kind}.js`)).toMatch(
        /_nativeFabricUIManage = nativeFabricUIManager,\s*createNode = _nativeFabricUIManage\.createNode,/,
      );
    },
  );
});
