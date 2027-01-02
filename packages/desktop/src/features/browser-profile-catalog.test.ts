import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createBrowserProfileCatalog } from "./browser-profile-catalog.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "profile-catalog-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const composed = "Caf\u00e9 1";
const decomposed = "Cafe\u0301 1";

async function created(
  promise: ReturnType<ReturnType<typeof createBrowserProfileCatalog>["create"]>,
) {
  const result = await promise;
  if (!result.ok) throw new Error(`create failed: ${result.code}`);
  return result.profile;
}

test("concurrent creates allocate stable bounded slugs and cycle distinct colors", async () => {
  const catalog = createBrowserProfileCatalog(directory);
  const names = [" Café ", "Cafe", "x".repeat(48), "x".repeat(49), "公司"];
  const rows = await Promise.all(names.map((name) => created(catalog.create({ name }))));
  expect(rows.map((row) => row.slug)).toEqual([
    "cafe",
    "cafe-2",
    "x".repeat(48),
    `${"x".repeat(46)}-2`,
    expect.stringMatching(/^profile-[a-f0-9]{8}$/),
  ]);
  expect(rows[0]).toEqual({ slug: "cafe", name: "Café", color: "violet" });
  expect(new Set(rows.map((row) => row.color)).size).toBe(rows.length);
  expect(await createBrowserProfileCatalog(directory).list()).toEqual(rows);
});

test("supports explicit colors, rename preserving slug, and removal while protecting default", async () => {
  const catalog = createBrowserProfileCatalog(directory);
  const work = await created(catalog.create({ name: "Work", color: "emerald" }));
  const customer = await created(catalog.create({ name: "Customer", color: "sky" }));
  expect(work).toEqual({ slug: "work", name: "Work", color: "emerald" });

  // Rename + recolor keeps the original slug so partition cookies survive.
  const renamed = await catalog.rename({
    slug: work.slug,
    name: "Staging admin",
    color: "orange",
  });
  expect(renamed).toEqual({
    ok: true,
    profile: { slug: "work", name: "Staging admin", color: "orange" },
  });

  // Same-name color-only edit succeeds.
  const recolored = await catalog.rename({
    slug: work.slug,
    name: "staging admin",
    color: "pink",
  });
  expect(recolored).toEqual({
    ok: true,
    profile: { slug: "work", name: "staging admin", color: "pink" },
  });

  // Rename rejects duplicate against another profile and rejects reserved "default".
  expect(await catalog.rename({ slug: work.slug, name: "customer", color: "pink" })).toEqual({
    ok: false,
    code: "duplicate",
  });
  expect(await catalog.rename({ slug: work.slug, name: "Default", color: "pink" })).toEqual({
    ok: false,
    code: "reserved",
  });
  expect(await catalog.rename({ slug: "default", name: "Anything", color: "pink" })).toEqual({
    ok: false,
    code: "reserved",
  });
  expect(await catalog.rename({ slug: "missing", name: "Anything", color: "pink" })).toEqual({
    ok: false,
    code: "not_found",
  });

  // Remove deletes named profile and rejects default / missing.
  expect(await catalog.remove({ slug: "default" })).toEqual({ ok: false, code: "reserved" });
  expect(await catalog.remove({ slug: "missing" })).toEqual({ ok: false, code: "not_found" });
  expect(await catalog.remove({ slug: customer.slug })).toEqual({ ok: true });
  expect(await createBrowserProfileCatalog(directory).list()).toEqual([
    { slug: "work", name: "staging admin", color: "pink" },
  ]);

  // Recreating a removed profile name in the same run allocates a fresh slug so it never reuses
  // an in-memory Electron session whose partition directory was deleted.
  const recreated = await created(catalog.create({ name: "Customer" }));
  expect(recreated.slug).toBe("customer-2");
});

test("reports typed errors for rejected creates and unreadable catalog", async () => {
  const catalog = createBrowserProfileCatalog(directory);
  const rejected = [
    [{ name: "  " }, "invalid"],
    [{ name: "a".repeat(81) }, "invalid"],
    [{ name: "Work", color: "neon" }, "invalid"],
    [{ name: "Default" }, "reserved"],
    [{ name: "  default  " }, "reserved"],
  ] as const;
  for (const [input, code] of rejected) {
    expect(await catalog.create(input)).toEqual({ ok: false, code });
  }
  await created(catalog.create({ name: "Work" }));
  expect(await catalog.create({ name: "work" })).toEqual({ ok: false, code: "duplicate" });
  await writeFile(path.join(directory, "browser-profiles.json"), "{");
  expect(await catalog.create({ name: "Next" })).toEqual({ ok: false, code: "io" });
  await expect(catalog.list()).rejects.toThrow();
});

test("persists zoom per profile with default 100, reset, and no bleed across profiles", async () => {
  const catalog = createBrowserProfileCatalog(directory);
  const work = await created(catalog.create({ name: "Work" }));

  // Default profile and named profiles both start at 100%.
  expect(await catalog.getZoomLevel({ slug: "default" })).toBe(100);
  expect(await catalog.getZoomLevel({ slug: work.slug })).toBe(100);

  // Saving a level for one profile never changes another profile's level.
  expect(await catalog.setZoomLevel({ slug: work.slug, percent: 150 })).toBe(150);
  expect(await catalog.getZoomLevel({ slug: work.slug })).toBe(150);
  expect(await catalog.getZoomLevel({ slug: "default" })).toBe(100);

  // The level survives a fresh catalog instance over the same user data directory.
  const reopened = createBrowserProfileCatalog(directory);
  expect(await reopened.getZoomLevel({ slug: work.slug })).toBe(150);

  // Reset is an explicit write of 100% for that profile only.
  expect(await reopened.setZoomLevel({ slug: work.slug, percent: 100 })).toBe(100);
  expect(await reopened.getZoomLevel({ slug: work.slug })).toBe(100);
  expect(await reopened.setZoomLevel({ slug: "default", percent: 125 })).toBe(125);
  expect(await reopened.getZoomLevel({ slug: "default" })).toBe(125);
  expect(await reopened.getZoomLevel({ slug: work.slug })).toBe(100);

  // Removing a profile drops its zoom; the default profile keeps its own.
  expect(await reopened.remove({ slug: work.slug })).toEqual({ ok: true });
  expect(await reopened.getZoomLevel({ slug: "default" })).toBe(125);
});

test("rejects zoom writes with an invalid slug or percent instead of trusting the renderer", async () => {
  const catalog = createBrowserProfileCatalog(directory);
  const rejected: unknown[] = [
    { slug: "Invalid Slug", percent: 125 },
    { slug: "", percent: 125 },
    { slug: "default", percent: 0 },
    { slug: "default", percent: 501 },
    { slug: "default", percent: 125.5 },
    { slug: "default", percent: "125" },
    { slug: "default" },
    { percent: 125 },
    { slug: "default", percent: 125, extra: true },
    null,
    "default",
  ];
  for (const input of rejected) {
    expect(await catalog.setZoomLevel(input)).toBeNull();
  }
  expect(await catalog.getZoomLevel({ slug: "Invalid Slug" })).toBeNull();
  expect(await catalog.getZoomLevel({ slug: "default" })).toBe(100);
});

test("canonically equivalent Unicode spellings collide while accented and plain stay distinct", async () => {
  for (const [stored, entered] of [
    [composed, decomposed],
    [decomposed, composed],
  ]) {
    const catalog = createBrowserProfileCatalog(await mkdtemp(path.join(directory, "nfc-")));
    await created(catalog.create({ name: stored }));
    expect(await catalog.create({ name: entered })).toEqual({
      ok: false,
      code: "duplicate",
    });
  }
  const catalog = createBrowserProfileCatalog(await mkdtemp(path.join(directory, "plain-")));
  const accented = await created(catalog.create({ name: "Café" }));
  const plain = await created(catalog.create({ name: "Cafe" }));
  expect([accented.slug, plain.slug]).toEqual(["cafe", "cafe-2"]);
  expect(await catalog.list()).toEqual([accented, plain]);
});

test("refuses zoom writes for named profiles that do not exist", async () => {
  const catalog = createBrowserProfileCatalog(directory);
  expect(await catalog.setZoomLevel({ slug: "missing-profile", percent: 150 })).toBeNull();
  expect(await catalog.getZoomLevel({ slug: "missing-profile" })).toBe(100);
  const work = await created(catalog.create({ name: "Work" }));
  expect(await catalog.setZoomLevel({ slug: work.slug, percent: 150 })).toBe(150);
});

test("keeps profiles readable when stored zoom levels are corrupt", async () => {
  const catalog = createBrowserProfileCatalog(directory);
  const work = await created(catalog.create({ name: "Work" }));
  await writeFile(
    path.join(directory, "browser-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: [{ slug: work.slug, name: "Work", color: work.color }],
      zoomLevels: { "Bad Slug": 9999, default: "loud" },
    }),
  );

  const reopened = createBrowserProfileCatalog(directory);
  expect(await reopened.list()).toEqual([work]);
  expect(await reopened.getZoomLevel({ slug: "default" })).toBe(100);
  expect(await reopened.setZoomLevel({ slug: "default", percent: 125 })).toBe(125);
  expect(await reopened.getZoomLevel({ slug: "default" })).toBe(125);
});
