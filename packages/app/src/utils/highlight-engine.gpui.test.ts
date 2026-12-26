import * as highlight from "@getpaseo/highlight";
import { expect, test } from "vitest";
import { createHighlightEngineLoader } from "./highlight-cache";
import { loadHighlightEngine } from "./highlight-engine.gpui";

// GPUI's V8 host only runs V8's own tasks after a JavaScript task, so in an idle
// app an asynchronous WebAssembly compile may never report back.
test("GPUI loads the engine without waiting for an asynchronous compile", async () => {
  const engine = {
    ...highlight,
    ensureHighlightReady: () => Promise.reject(new Error("GPUI must not compile asynchronously")),
  };

  await expect(loadHighlightEngine(async () => engine)).resolves.toBe(engine);
});

test("GPUI highlights with the Pierre engine", async () => {
  const loader = createHighlightEngineLoader(loadHighlightEngine);
  await loader.ensureLoaded();
  const [line] = loader.tokenizeToLines("const answer: u32 = 42;", "main.zig") ?? [];
  expect(line?.[0]).toEqual({ text: "const", style: "keyword" });
});
