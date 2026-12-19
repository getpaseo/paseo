import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHighlightEngineLoader } from "./highlight-cache";
import { loadHighlightEngine } from "./highlight-engine.native";

// Hermes, on iOS and Android, has neither of these.
const hermesMissing = ["WebAssembly", "TransformStream"] as const;
const saved = hermesMissing.map((name) => [name, Reflect.get(globalThis, name)] as const);

beforeAll(() => {
  for (const name of hermesMissing) Reflect.deleteProperty(globalThis, name);
});

afterAll(() => {
  for (const [name, value] of saved) Reflect.set(globalThis, name, value);
});

describe("the native highlight engine", () => {
  it("highlights on a runtime without WebAssembly", async () => {
    const loader = createHighlightEngineLoader(loadHighlightEngine);
    expect(await loader.ensureLoaded()).not.toBeNull();

    expect(loader.tokenizeToLines("const a = 1;", "a.ts")?.[0][0]).toEqual({
      text: "const",
      style: "keyword",
    });
  });
});
