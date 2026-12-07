import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isNamedBrowserProfileSlug } from "./browser-partition.js";
import { BROWSER_PROFILE_COLORS, type BrowserProfileColor } from "./browser-profile.js";

const colorSchema = z.enum(BROWSER_PROFILE_COLORS);
const nameSchema = z.string().trim().min(1).max(80);
const slugSchema = z.string().min(1);

const createInputSchema = z.strictObject({
  name: nameSchema,
  color: colorSchema.optional(),
});

const renameInputSchema = z.strictObject({
  slug: slugSchema,
  name: nameSchema,
  color: colorSchema,
});

const removeInputSchema = z.strictObject({
  slug: slugSchema,
});

const entrySchema = z.strictObject({
  slug: slugSchema.refine(isNamedBrowserProfileSlug),
  name: nameSchema,
  color: colorSchema,
});

const catalogSchema = z.strictObject({
  version: z.literal(1),
  profiles: z.array(entrySchema),
});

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

  async function list(): Promise<BrowserProfileCatalogEntry[]> {
    try {
      return catalogSchema.parse(JSON.parse(await readFile(file, "utf8"))).profiles;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async function persist(profiles: BrowserProfileCatalogEntry[]): Promise<boolean> {
    const temp = `${file}.${randomUUID()}`;
    try {
      await writeFile(temp, JSON.stringify({ version: 1, profiles }), { mode: 0o600 });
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
    const parsed = createInputSchema.safeParse(input);
    if (!parsed.success) return { ok: false, code: "invalid" };
    const { name } = parsed.data;
    if (nameKey(name) === "default") return { ok: false, code: "reserved" };
    const profiles = await list().catch(() => null);
    if (!profiles) return { ok: false, code: "io" };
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
      color: parsed.data.color ?? pickNextColor(profiles),
    };
    const saved = await persist([...profiles, profile]);
    if (!saved) return { ok: false, code: "io" };
    return { ok: true, profile };
  }

  async function update(input: unknown): Promise<BrowserProfileMutationResult> {
    const parsed = renameInputSchema.safeParse(input);
    if (!parsed.success) return { ok: false, code: "invalid" };
    const { slug, name, color } = parsed.data;
    if (slug === "default" || nameKey(name) === "default") {
      return { ok: false, code: "reserved" };
    }
    if (!isNamedBrowserProfileSlug(slug)) return { ok: false, code: "invalid" };
    const profiles = await list().catch(() => null);
    if (!profiles) return { ok: false, code: "io" };
    const index = profiles.findIndex((row) => row.slug === slug);
    if (index === -1) return { ok: false, code: "not_found" };
    if (profiles.some((row) => row.slug !== slug && nameKey(row.name) === nameKey(name))) {
      return { ok: false, code: "duplicate" };
    }
    const updated: BrowserProfileCatalogEntry = { slug, name, color };
    const next = [...profiles];
    next[index] = updated;
    const saved = await persist(next);
    if (!saved) return { ok: false, code: "io" };
    return { ok: true, profile: updated };
  }

  async function removeEntry(input: unknown): Promise<BrowserProfileRemoveResult> {
    const parsed = removeInputSchema.safeParse(input);
    if (!parsed.success) return { ok: false, code: "invalid" };
    const { slug } = parsed.data;
    if (slug === "default") return { ok: false, code: "reserved" };
    if (!isNamedBrowserProfileSlug(slug)) return { ok: false, code: "invalid" };
    const profiles = await list().catch(() => null);
    if (!profiles) return { ok: false, code: "io" };
    const next = profiles.filter((row) => row.slug !== slug);
    if (next.length === profiles.length) return { ok: false, code: "not_found" };
    const saved = await persist(next);
    if (!saved) return { ok: false, code: "io" };
    retiredSlugs.add(slug);
    return { ok: true };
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
  };
}
