import { expect, test } from "vitest";
import {
  DEFAULT_BROWSER_PROFILE_SLUG,
  getBrowserProfilePartition,
  isNamedBrowserProfileSlug,
  PASEO_BROWSER_DEFAULT_PARTITION,
  pickNextBrowserProfileColor,
  resolveBrowserProfile,
} from "./profiles";

test("maps default and named slugs synchronously to persistent partitions", () => {
  expect(getBrowserProfilePartition(DEFAULT_BROWSER_PROFILE_SLUG)).toBe(
    PASEO_BROWSER_DEFAULT_PARTITION,
  );
  expect(getBrowserProfilePartition("work")).toBe("persist:paseo-profile-work");
  expect(getBrowserProfilePartition("staging-admin")).toBe("persist:paseo-profile-staging-admin");
  expect(getBrowserProfilePartition("Invalid Slug")).toBe(PASEO_BROWSER_DEFAULT_PARTITION);
  expect(isNamedBrowserProfileSlug("work")).toBe(true);
  expect(isNamedBrowserProfileSlug("default")).toBe(false);
});

test("cycles unused identity colors when creating new profiles", () => {
  expect(pickNextBrowserProfileColor([])).toBe("violet");
  expect(pickNextBrowserProfileColor([{ slug: "work", name: "Work", color: "violet" }])).toBe(
    "sky",
  );
});

test("resolves profile display metadata from catalog with Default fallback", () => {
  const catalog = [{ slug: "work", name: "Work", color: "emerald" as const }];
  expect(resolveBrowserProfile("work", catalog, "Default")).toEqual({
    slug: "work",
    name: "Work",
    color: "emerald",
  });
  expect(resolveBrowserProfile("default", catalog, "Default")).toEqual({
    slug: "default",
    name: "Default",
    color: null,
  });
  expect(resolveBrowserProfile("deleted", catalog, "Default")).toEqual({
    slug: "default",
    name: "Default",
    color: null,
  });
});
