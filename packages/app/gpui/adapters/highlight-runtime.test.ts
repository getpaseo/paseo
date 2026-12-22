import { afterAll, beforeAll, expect, test, vi } from "vitest";

// GPUI's V8 runtime has none of these, and the highlight engine needs them or a
// stand-in. Remove the platform's own, load the adapters, then highlight.
const MISSING_ON_GPUI = ["TextEncoder", "TextDecoder", "TransformStream", "atob", "btoa"] as const;

const platform = {
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
  TransformStream: globalThis.TransformStream,
  atob: globalThis.atob,
  btoa: globalThis.btoa,
  // The adapters replace these even where the platform has its own.
  URL: globalThis.URL,
  URLSearchParams: globalThis.URLSearchParams,
};

beforeAll(async () => {
  vi.resetModules();
  for (const name of MISSING_ON_GPUI) Reflect.deleteProperty(globalThis, name);
  await import("./text-encoding");
  await import("./web-globals");
});

afterAll(() => {
  Object.assign(globalThis, platform);
});

test("the highlight engine runs on the GPUI adapters", async () => {
  expect(globalThis.TextEncoder).not.toBe(platform.TextEncoder);
  expect(globalThis.TransformStream).toBeUndefined();
  expect(globalThis.atob).not.toBe(platform.atob);
  // Started the way the app starts it on GPUI, so the engine compiles on first use.
  const { loadHighlightEngine } = await import("../../src/utils/highlight-engine.gpui");
  const { highlightCode } = await loadHighlightEngine();

  const code = 'const greeting = "héllo 👋 世界";\nreturn greeting;';
  const lines = highlightCode(code, "greeting.ts");

  expect(lines.map((line) => line.map((token) => token.text).join("")).join("\n")).toBe(code);
  expect(lines[0]).toContainEqual({ text: "const", style: "keyword" });
});

test.each([
  ["plain", 8],
  ["héllo", 6],
  ["héllo", 2],
  ["a👋b", 6],
  ["a👋b", 4],
  ["\ud800x", 8],
  ["", 4],
])("encodeInto writes %j into %i bytes as the platform does", (input, size) => {
  const expected = new Uint8Array(size);
  const actual = new Uint8Array(size);

  const expectedResult = new platform.TextEncoder().encodeInto(input, expected);
  const actualResult = new globalThis.TextEncoder().encodeInto(input, actual);

  expect(actualResult).toEqual(expectedResult);
  expect(actual).toEqual(expected);
});
