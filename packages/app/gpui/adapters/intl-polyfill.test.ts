import { afterEach, expect, test } from "vitest";

const nativeIntl = globalThis.Intl;
const requiredApis = [
  "getCanonicalLocales",
  "Locale",
  "PluralRules",
  "NumberFormat",
  "DateTimeFormat",
  "DisplayNames",
  "Segmenter",
] as const;

afterEach(() => {
  Object.defineProperty(globalThis, "Intl", {
    value: nativeIntl,
    configurable: true,
    writable: true,
  });
});

// Separate test file so Vitest's per-file worker guarantees FormatJS side-effect
// ESM modules have not already run against the native Intl global.
test("installs full FormatJS polyfills and system timezone when Intl is absent", async () => {
  Object.defineProperty(globalThis, "Intl", {
    value: undefined,
    configurable: true,
    writable: true,
  });

  const { installIntlPolyfills } = await import("./intl-polyfill");
  installIntlPolyfills(() => "Europe/Berlin");

  for (const name of requiredApis) {
    expect(typeof globalThis.Intl[name]).toBe("function");
  }
  expect(new Intl.DateTimeFormat("en").resolvedOptions().timeZone).toBe("Europe/Berlin");
  expect(new Intl.NumberFormat("en").format(1234)).toBe("1,234");
  expect(new Intl.PluralRules("en").select(2)).toBe("other");
  expect(new Intl.DisplayNames(["en"], { type: "language" }).of("de")).toBe("German");
  expect(
    [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment("a👋b")].map(
      (part) => part.segment,
    ),
  ).toEqual(["a", "👋", "b"]);
});
