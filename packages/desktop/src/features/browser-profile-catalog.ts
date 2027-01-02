import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isNamedBrowserProfileSlug } from "./browser-partition.js";
import { BROWSER_PROFILE_COLORS, type BrowserProfileColor } from "./browser-profile.js";

const VALID_COLORS = new Set<string>(BROWSER_PROFILE_COLORS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

function parseColor(value: unknown): BrowserProfileColor | null {
  return typeof value === "string" && VALID_COLORS.has(value)
    ? (value as BrowserProfileColor)
    : null;
}

function parseName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 80 ? trimmed : null;
}

export interface BrowserProfileCreateInput {
  name: string;
  color?: BrowserProfileColor;
}

export interface BrowserProfileRenameInput {
  slug: string;
  name: string;
  color: BrowserProfileColor;
}

export interface BrowserProfileRemoveInput {
  slug: string;
}

function parseCreateInput(input: unknown): BrowserProfileCreateInput | null {
  if (!isRecord(input) || !hasOnlyAllowedKeys(input, ["name", "color"])) return null;
  const name = parseName(input.name);
  if (!name) return null;
  if (input.color === undefined) return { name };
  const color = parseColor(input.color);
  return color ? { name, color } : null;
}

function parseRenameInput(input: unknown): BrowserProfileRenameInput | null {
  if (!isRecord(input) || !hasOnlyAllowedKeys(input, ["slug", "name", "color"])) return null;
  if (typeof input.slug !== "string" || input.slug.length === 0) return null;
  const name = parseName(input.name);
  const color = parseColor(input.color);
  return name && color ? { slug: input.slug, name, color } : null;
}

function parseRemoveInput(input: unknown): BrowserProfileRemoveInput | null {
  if (!isRecord(input) || !hasOnlyAllowedKeys(input, ["slug"])) return null;
  return typeof input.slug === "string" && input.slug.length > 0 ? { slug: input.slug } : null;
}

function parseCatalog(input: unknown): BrowserProfileCatalogData {
  if (
    !isRecord(input) ||
    !hasOnlyAllowedKeys(input, ["version", "profiles", "zoomLevels"]) ||
    input.version !== 1 ||
    !Array.isArray(input.profiles)
  ) {
    throw new Error("Invalid browser profiles catalog");
  }
  const entries: BrowserProfileCatalogEntry[] = [];
  for (const row of input.profiles) {
    if (!isRecord(row) || !hasOnlyAllowedKeys(row, ["slug", "name", "color"])) {
      throw new Error("Invalid browser profile entry");
    }
    if (typeof row.slug !== "string" || !isNamedBrowserProfileSlug(row.slug)) {
      throw new Error("Invalid browser profile slug");
    }
    const name = parseName(row.name);
    const color = parseColor(row.color);
    if (!name || !color) {
      throw new Error("Invalid browser profile fields");
    }
    entries.push({ slug: row.slug, name, color });
  }
  // Zoom data is separable from the profile list: a corrupt zoom entry must
  // never make the profiles themselves unreadable.
  let zoomLevels: Record<string, number> = {};
  try {
    zoomLevels = parseZoomLevels(input.zoomLevels);
  } catch (error) {
    console.warn("[browser-profile-catalog] ignoring invalid stored zoom levels", error);
  }
  return { profiles: entries, zoomLevels };
}

// Per-profile pane zoom (decision Q-D2: persisted per profile, default 100%).
// The renderer is never trusted: main validates the slug and clamps the
// percent to the Chromium-displayable range before anything is stored.
export const BROWSER_ZOOM_MIN_PERCENT = 25;
export const BROWSER_ZOOM_MAX_PERCENT = 500;
export const BROWSER_ZOOM_DEFAULT_PERCENT = 100;

interface BrowserProfileCatalogData {
  profiles: BrowserProfileCatalogEntry[];
  zoomLevels: Record<string, number>;
}

function parseZoomSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value === "default" || isNamedBrowserProfileSlug(value) ? value : null;
}

function parseZoomPercent(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= BROWSER_ZOOM_MIN_PERCENT &&
    value <= BROWSER_ZOOM_MAX_PERCENT
    ? value
    : null;
}

function parseZoomLevels(input: unknown): Record<string, number> {
  if (input === undefined) return {};
  if (!isRecord(input)) {
    throw new Error("Invalid browser profile zoom levels");
  }
  const levels: Record<string, number> = {};
  for (const [slug, value] of Object.entries(input)) {
    const parsedSlug = parseZoomSlug(slug);
    const percent = parseZoomPercent(value);
    if (!parsedSlug || percent === null) {
      throw new Error("Invalid browser profile zoom level");
    }
    levels[parsedSlug] = percent;
  }
  return levels;
}

function parseZoomLevelInput(input: unknown): { slug: string } | null {
  if (!isRecord(input) || !hasOnlyAllowedKeys(input, ["slug"])) return null;
  const slug = parseZoomSlug(input.slug);
  return slug ? { slug } : null;
}

function parseZoomLevelWriteInput(input: unknown): { slug: string; percent: number } | null {
  if (!isRecord(input) || !hasOnlyAllowedKeys(input, ["slug", "percent"])) return null;
  const slug = parseZoomSlug(input.slug);
  const percent = parseZoomPercent(input.percent);
  return slug && percent !== null ? { slug, percent } : null;
}

export interface BrowserProfileCatalogEntry {
  slug: string;
  name: string;
  color: BrowserProfileColor;
}

export type BrowserProfileMutationError = "duplicate" | "reserved" | "invalid" | "not_found" | "io";

export type BrowserProfileMutationResult =
  | { ok: true; profile: BrowserProfileCatalogEntry }
  | { ok: false; code: BrowserProfileMutationError };

export type BrowserProfileRemoveResult =
  | { ok: true }
  | { ok: false; code: "reserved" | "invalid" | "not_found" | "io" };

function foldedSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
}

// Canonically equivalent spellings (é vs e + U+0301) name the same profile.
function nameKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

function pickNextColor(existing: readonly BrowserProfileCatalogEntry[]): BrowserProfileColor {
  const used = new Set(existing.map((profile) => profile.color));
  for (const color of BROWSER_PROFILE_COLORS) {
    if (!used.has(color)) return color;
  }
  return BROWSER_PROFILE_COLORS[existing.length % BROWSER_PROFILE_COLORS.length];
}

export function createBrowserProfileCatalog(userData: string) {
  const file = path.join(userData, "browser-profiles.json");
  let writer = Promise.resolve();
  // Slugs removed in this process run keep a cached Electron session in memory; never reuse them
  // until the app restarts and prunes their partition folders cleanly.
  const retiredSlugs = new Set<string>();

  async function readCatalog(): Promise<BrowserProfileCatalogData> {
    try {
      return parseCatalog(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { profiles: [], zoomLevels: {} };
      }
      throw error;
    }
  }

  async function list(): Promise<BrowserProfileCatalogEntry[]> {
    return (await readCatalog()).profiles;
  }

  async function persist(data: BrowserProfileCatalogData): Promise<boolean> {
    const temp = `${file}.${randomUUID()}`;
    const hasZoomLevels = Object.keys(data.zoomLevels).length > 0;
    const payload = hasZoomLevels
      ? { version: 1, profiles: data.profiles, zoomLevels: data.zoomLevels }
      : { version: 1, profiles: data.profiles };
    try {
      await writeFile(temp, JSON.stringify(payload), { mode: 0o600 });
      await rename(temp, file);
      return true;
    } catch {
      return false;
    } finally {
      await rm(temp, { force: true });
    }
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = writer.then(operation);
    writer = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function append(input: unknown): Promise<BrowserProfileMutationResult> {
    const parsed = parseCreateInput(input);
    if (!parsed) return { ok: false, code: "invalid" };
    const { name } = parsed;
    if (nameKey(name) === "default") return { ok: false, code: "reserved" };
    const data = await readCatalog().catch(() => null);
    if (!data) return { ok: false, code: "io" };
    const profiles = data.profiles;
    if (profiles.some((existing) => nameKey(existing.name) === nameKey(name))) {
      return { ok: false, code: "duplicate" };
    }
    const base = foldedSlug(name) || `profile-${randomUUID().slice(0, 8)}`;
    if (!isNamedBrowserProfileSlug(base)) return { ok: false, code: "reserved" };
    let slug = base;
    for (let n = 2; retiredSlugs.has(slug) || profiles.some((row) => row.slug === slug); n++) {
      const suffix = `-${n}`;
      slug = base.slice(0, 48 - suffix.length).replace(/-+$/, "") + suffix;
    }
    const profile: BrowserProfileCatalogEntry = {
      slug,
      name,
      color: parsed.color ?? pickNextColor(profiles),
    };
    const saved = await persist({ profiles: [...profiles, profile], zoomLevels: data.zoomLevels });
    if (!saved) return { ok: false, code: "io" };
    return { ok: true, profile };
  }

  async function update(input: unknown): Promise<BrowserProfileMutationResult> {
    const parsed = parseRenameInput(input);
    if (!parsed) return { ok: false, code: "invalid" };
    const { slug, name, color } = parsed;
    if (slug === "default" || nameKey(name) === "default") {
      return { ok: false, code: "reserved" };
    }
    if (!isNamedBrowserProfileSlug(slug)) return { ok: false, code: "invalid" };
    const data = await readCatalog().catch(() => null);
    if (!data) return { ok: false, code: "io" };
    const profiles = data.profiles;
    const index = profiles.findIndex((row) => row.slug === slug);
    if (index === -1) return { ok: false, code: "not_found" };
    if (profiles.some((row) => row.slug !== slug && nameKey(row.name) === nameKey(name))) {
      return { ok: false, code: "duplicate" };
    }
    const updated: BrowserProfileCatalogEntry = { slug, name, color };
    const next = [...profiles];
    next[index] = updated;
    const saved = await persist({ profiles: next, zoomLevels: data.zoomLevels });
    if (!saved) return { ok: false, code: "io" };
    return { ok: true, profile: updated };
  }

  async function removeEntry(input: unknown): Promise<BrowserProfileRemoveResult> {
    const parsed = parseRemoveInput(input);
    if (!parsed) return { ok: false, code: "invalid" };
    const { slug } = parsed;
    if (slug === "default") return { ok: false, code: "reserved" };
    if (!isNamedBrowserProfileSlug(slug)) return { ok: false, code: "invalid" };
    const data = await readCatalog().catch(() => null);
    if (!data) return { ok: false, code: "io" };
    const profiles = data.profiles;
    const next = profiles.filter((row) => row.slug !== slug);
    if (next.length === profiles.length) return { ok: false, code: "not_found" };
    const zoomLevels = { ...data.zoomLevels };
    delete zoomLevels[slug];
    const saved = await persist({ profiles: next, zoomLevels });
    if (!saved) return { ok: false, code: "io" };
    retiredSlugs.add(slug);
    return { ok: true };
  }

  async function readZoomLevel(input: unknown): Promise<number | null> {
    const parsed = parseZoomLevelInput(input);
    if (!parsed) return null;
    const data = await readCatalog().catch(() => null);
    if (!data) return null;
    return data.zoomLevels[parsed.slug] ?? BROWSER_ZOOM_DEFAULT_PERCENT;
  }

  async function writeZoomLevel(input: unknown): Promise<number | null> {
    const parsed = parseZoomLevelWriteInput(input);
    if (!parsed) return null;
    const data = await readCatalog().catch(() => null);
    if (!data) return null;
    // Never store orphan zoom for a profile that does not exist.
    if (
      parsed.slug !== "default" &&
      !data.profiles.some((profile) => profile.slug === parsed.slug)
    ) {
      return null;
    }
    const saved = await persist({
      profiles: data.profiles,
      zoomLevels: { ...data.zoomLevels, [parsed.slug]: parsed.percent },
    });
    return saved ? parsed.percent : null;
  }

  return {
    list,
    create(input: unknown): Promise<BrowserProfileMutationResult> {
      return enqueue(() => append(input));
    },
    rename(input: unknown): Promise<BrowserProfileMutationResult> {
      return enqueue(() => update(input));
    },
    remove(input: unknown): Promise<BrowserProfileRemoveResult> {
      return enqueue(() => removeEntry(input));
    },
    getZoomLevel(input: unknown): Promise<number | null> {
      return readZoomLevel(input);
    },
    setZoomLevel(input: unknown): Promise<number | null> {
      return enqueue(() => writeZoomLevel(input));
    },
  };
}
