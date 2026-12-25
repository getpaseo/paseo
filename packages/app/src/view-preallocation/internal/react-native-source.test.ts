import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { PLAIN_VIEW } from "./plain-views";

const root = dirname(require.resolve("react-native/package.json"));
const read = (path: string) => readFileSync(join(root, path), "utf8");

const nativeSources = ["ReactCommon", "ReactAndroid/src/main/jni"].flatMap((folder) =>
  readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
    .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\.(cpp|h)$/.test(file) && !/\/(tests|test_helper)\//.test(file))
    .map((file) => ({ file, source: read(file) })),
);

/** The C++ file of every match, listed once per match. */
function filesWith(pattern: RegExp): string[] {
  return nativeSources
    .flatMap(({ file, source }) => Array.from(source.matchAll(pattern), () => file))
    .sort();
}

/** Every value the release levels give a flag, as `file: declaration`. */
function flagValues(flag: string): string[] {
  const folder = "ReactAndroid/src/main/java/com/facebook/react/internal/featureflags";
  return readdirSync(join(root, folder))
    .filter((file) => /(Defaults|Overrides_\w+)\.kt$/.test(file))
    .flatMap((file) => {
      const declarations = read(`${folder}/${file}`).match(new RegExp(`fun ${flag}\\(\\).*`, "g"));
      return (declarations ?? []).map((declaration) => `${file}: ${declaration}`);
    });
}

/** What the workaround relies on. A React Native upgrade that breaks one of these fails here. */
describe("React Native's source", () => {
  it("still calls the plain view by the name the workaround looks for", () => {
    expect(read("Libraries/Components/View/ViewNativeComponent.js")).toContain(
      `uiViewClassName: '${PLAIN_VIEW}'`,
    );
  });

  it.each(["dev", "prod", "profiling"])(
    "hands createNode to the %s renderer as it loads",
    (kind) => {
      expect(read(`Libraries/Renderer/implementations/ReactFabric-${kind}.js`)).toMatch(
        /_nativeFabricUIManage = nativeFabricUIManager,\s*createNode = _nativeFabricUIManage\.createNode,/,
      );
    },
  );

  // Every step from creating a node to queueing its view. A second caller of any of them is a way
  // past the workaround.
  it.each([
    {
      step: "createNode",
      call: /->createNode\(/g,
      callers: [
        "ReactCommon/react/renderer/uimanager/UIManagerBinding.cpp",
        // Needs `viewTransitionEnabled`, which is off. See below.
        "ReactCommon/react/renderer/viewtransition/ViewTransitionModule.cpp",
      ],
    },
    {
      step: "uiManagerDidCreateShadowNode",
      call: /->uiManagerDidCreateShadowNode\(/g,
      callers: ["ReactCommon/react/renderer/uimanager/UIManager.cpp"],
    },
    {
      step: "schedulerDidRequestPreliminaryViewAllocation",
      call: /->schedulerDidRequestPreliminaryViewAllocation\(/g,
      callers: ["ReactCommon/react/renderer/scheduler/Scheduler.cpp"],
    },
    {
      step: "maybePreallocateShadowNode",
      call: /->maybePreallocateShadowNode\(/g,
      callers: ["ReactAndroid/src/main/jni/react/fabric/FabricUIManagerBinding.cpp"],
    },
    {
      step: "adding to the queue",
      call: /preallocatedViewsQueue_\.\w/g,
      callers: ["ReactAndroid/src/main/jni/react/fabric/FabricMountingManager.cpp"],
    },
  ])("queues views from one place only: $step", ({ call, callers }) => {
    expect(filesWith(call)).toEqual(callers);
  });

  it("queues a view when it is created, not when it is cloned", () => {
    const source = read("ReactCommon/react/renderer/uimanager/UIManager.cpp");
    const call = source.indexOf("->uiManagerDidCreateShadowNode(");
    expect(call).toBeGreaterThan(source.indexOf("UIManager::createNode("));
    expect(call).toBeLessThan(source.indexOf("UIManager::cloneNode("));
  });

  it("queues only views that have an Android view", () => {
    expect(read("ReactAndroid/src/main/jni/react/fabric/FabricMountingManager.cpp")).toMatch(
      /maybePreallocateShadowNode\([^)]*\) \{\s*if \(!shadowNode\.getTraits\(\)\.check\(ShadowNodeTraits::(Trait::)?FormsView\)\) \{\s*return;/,
    );
  });

  // A view with no props must have no reason for an Android view. These are the only two reasons whose
  // neutral value is not empty, zero, false or an enum's default.
  it("gives a plain view without props no reason to have an Android view", () => {
    const defaults = read("ReactCommon/react/renderer/components/view/BaseViewProps.h");
    expect(defaults).toContain("bool collapsable{true};");
    expect(defaults).toContain("Float opacity{1.0};");
  });

  it("takes an Android view away from plain views only", () => {
    expect(filesWith(/\bunset\(\s*ShadowNodeTraits::(Trait::)?FormsView\s*\)/g)).toEqual([
      "ReactCommon/react/renderer/components/view/ViewShadowNode.cpp",
    ]);
  });

  it("flattens other components for display: contents only", () => {
    expect(filesWith(/\bset\(\s*ShadowNodeTraits::(Trait::)?ForceFlattenView\s*\)/g)).toEqual([
      "ReactCommon/react/renderer/components/view/YogaLayoutableShadowNode.cpp",
    ]);
    expect(read("ReactCommon/react/renderer/components/view/YogaLayoutableShadowNode.cpp")).toMatch(
      /== YGDisplayContents\) \{\s*ShadowNode::traits_\.set\(ShadowNodeTraits::(Trait::)?ForceFlattenView\)/,
    );
  });

  // The first creates nodes from C++. The other two make React Native remove other components'
  // Android views too, while they are mounted.
  it.each(["viewTransitionEnabled", "useTraitHiddenOnAndroid", "enableViewCulling"])(
    "leaves %s off on every release level",
    (flag) => {
      expect(flagValues(flag)).toEqual([
        `ReactNativeFeatureFlagsDefaults.kt: fun ${flag}(): Boolean = false`,
      ]);
    },
  );
});
