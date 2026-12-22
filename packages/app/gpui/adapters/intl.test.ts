import { afterEach, beforeEach, expect, test, vi } from "vitest";

const nativeIntl = globalThis.Intl;
const nativeConstructors = {
  getCanonicalLocales: nativeIntl.getCanonicalLocales,
  Locale: nativeIntl.Locale,
  PluralRules: nativeIntl.PluralRules,
  NumberFormat: nativeIntl.NumberFormat,
  DateTimeFormat: nativeIntl.DateTimeFormat,
  DisplayNames: nativeIntl.DisplayNames,
  Segmenter: nativeIntl.Segmenter,
};

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  Object.defineProperty(globalThis, "Intl", {
    value: nativeIntl,
    configurable: true,
    writable: true,
  });
  Object.assign(nativeIntl, nativeConstructors);
});

test("preserves native ICU Intl constructors when all APIs are already present", async () => {
  await import("./intl");

  expect(globalThis.Intl).toBe(nativeIntl);
  for (const [name, ctor] of Object.entries(nativeConstructors)) {
    expect(globalThis.Intl[name]).toBe(ctor);
  }
  expect(new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Berlin" }).format(0)).toBeTruthy();
  expect(new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(12.345)).toBe("12.35");
  expect(new Intl.PluralRules("en-US").select(1)).toBe("one");
  expect(new Intl.DisplayNames(["en-US"], { type: "language" }).of("fr")).toBe("French");
  expect(
    [...new Intl.Segmenter("en-US", { granularity: "grapheme" }).segment("a👋b")].map(
      (part) => part.segment,
    ),
  ).toEqual(["a", "👋", "b"]);
});

test("skips querying the desktop timezone when native Intl is already present", async () => {
  const { installIntlPolyfills } = await import("./intl-polyfill");
  let queried = false;
  installIntlPolyfills(() => {
    queried = true;
    throw new Error("should not query desktop timezone when native Intl is present");
  });
  expect(queried).toBe(false);
});

test("polyfills only missing Intl APIs while keeping existing native constructors", async () => {
  Object.defineProperty(nativeIntl, "DisplayNames", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(nativeIntl, "Segmenter", {
    value: undefined,
    configurable: true,
    writable: true,
  });

  await import("./intl");

  expect(globalThis.Intl.getCanonicalLocales).toBe(nativeConstructors.getCanonicalLocales);
  expect(globalThis.Intl.Locale).toBe(nativeConstructors.Locale);
  expect(globalThis.Intl.PluralRules).toBe(nativeConstructors.PluralRules);
  expect(globalThis.Intl.NumberFormat).toBe(nativeConstructors.NumberFormat);
  expect(globalThis.Intl.DateTimeFormat).toBe(nativeConstructors.DateTimeFormat);
  expect(typeof globalThis.Intl.DisplayNames).toBe("function");
  expect(typeof globalThis.Intl.Segmenter).toBe("function");
  expect(new Intl.DisplayNames(["en-US"], { type: "language" }).of("fr")).toBe("French");
  expect(
    [...new Intl.Segmenter("en-US", { granularity: "grapheme" }).segment("a👋b")].map(
      (part) => part.segment,
    ),
  ).toEqual(["a", "👋", "b"]);
});
