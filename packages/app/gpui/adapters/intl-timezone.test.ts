/* oxlint-disable import/no-unassigned-import -- Exercise the actual GPUI Intl implementation. */
import "@formatjs/intl-datetimeformat/polyfill-force.js";
import "@formatjs/intl-datetimeformat/locale-data/en.js";
import "@formatjs/intl-datetimeformat/add-all-tz.js";
import { afterEach, expect, test } from "vitest";
import { applySystemTimeZone, setDefaultTimeZone } from "./intl-timezone";

afterEach(() => setDefaultTimeZone("UTC"));

test.each([
  ["GMT", "UTC"],
  ["gmt", "UTC"],
  ["UTC", "UTC"],
  ["Europe/Berlin", "Europe/Berlin"],
  ["US/Pacific", "America/Los_Angeles"],
])("initializes the system timezone %s as %s", (systemZone, expectedZone) => {
  setDefaultTimeZone(systemZone);
  expect(new Intl.DateTimeFormat("en").resolvedOptions().timeZone).toBe(expectedZone);
});

test("does not silently replace an invalid system timezone", () => {
  expect(() => setDefaultTimeZone("Invalid/Zone")).toThrow(RangeError);
});

test.each([
  [":/etc/localtime", "UTC"],
  ["EST5EDT,M3.2.0,M11.1.0", "UTC"],
  ["Europe/Berlin", "Europe/Berlin"],
  ["GMT", "UTC"],
])(
  "falls back to UTC on startup when host timezone %s is unsupported by FormatJS",
  (systemZone, expectedZone) => {
    expect(applySystemTimeZone(systemZone)).toBe(expectedZone);
    expect(new Intl.DateTimeFormat("en").resolvedOptions().timeZone).toBe(expectedZone);
  },
);
