import { afterAll, beforeAll, expect, test } from "vitest";
import { ensureHighlightEngineLoaded, tokenizeToLines } from "./highlight-cache.gpui";

// GPUI's V8 host only runs V8's own tasks after a JavaScript task, so in an idle
// app an asynchronous WebAssembly compile may never report back.
const compile = WebAssembly.compile;

beforeAll(() => {
  WebAssembly.compile = () => new Promise<never>(() => {});
});

afterAll(() => {
  WebAssembly.compile = compile;
});

test("GPUI highlights without waiting for an asynchronous compile", async () => {
  await ensureHighlightEngineLoaded();
  const [line] = tokenizeToLines("const answer: u32 = 42;", "main.zig") ?? [];
  expect(line?.[0]).toEqual({ text: "const", style: "keyword" });
});
