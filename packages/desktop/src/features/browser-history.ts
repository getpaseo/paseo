import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_BROWSER_PROFILE_SLUG, isNamedBrowserProfileSlug } from "./browser-partition.js";

/**
 * Per-profile browser history + bookmarks, owned by the desktop main process.
 *
 * Retention: at most 500 history entries and 500 bookmarks per profile slug.
 * History eviction is oldest-first; a new bookmark beyond the cap is rejected
 * with code "limit" instead of evicting silently. Only http(s) navigations are recorded;
 * about:blank, internal paseo:// pages, and other schemes are skipped.
 * Search ranking is recency descending (visitedAt, then createdAt for
 * bookmarks), with URL ascending as the deterministic tie-break.
 */
export const BROWSER_HISTORY_MAX_ENTRIES_PER_PROFILE = 500;
export const BROWSER_BOOKMARK_MAX_ENTRIES_PER_PROFILE = 500;

const MAX_TITLE_LENGTH = 500;

export interface BrowserHistoryEntry {
  profileSlug: string;
  url: string;
  title: string;
  visitedAt: string;
}

export interface BrowserBookmarkEntry {
  profileSlug: string;
  url: string;
  title: string;
  createdAt: string;
}

export type BrowserHistoryMutationError = "invalid" | "not_found" | "io" | "limit";
export type BrowserHistoryRecordResult =
  | { ok: true; entry: BrowserHistoryEntry | null }
  | { ok: false; code: BrowserHistoryMutationError };
export type BrowserBookmarkAddResult =
  | { ok: true; bookmark: BrowserBookmarkEntry }
  | { ok: false; code: BrowserHistoryMutationError };
export type BrowserBookmarkRemoveResult =
  | { ok: true }
  | { ok: false; code: BrowserHistoryMutationError };
export type BrowserHistoryClearResult =
  | { ok: true }
  | { ok: false; code: BrowserHistoryMutationError };
export type BrowserHistoryRemoveProfileResult = BrowserHistoryClearResult;

export interface BrowserHistoryStoreOptions {
  now?: () => Date;
  maxEntriesPerProfile?: number;
  maxBookmarksPerProfile?: number;
}

interface ProfileData {
  history: BrowserHistoryEntry[];
  bookmarks: BrowserBookmarkEntry[];
}

const historyEntrySchema = z.strictObject({
  profileSlug: z.string(),
  url: z.string(),
  title: z.string(),
  visitedAt: z.string(),
});
const bookmarkEntrySchema = z.strictObject({
  profileSlug: z.string(),
  url: z.string(),
  title: z.string(),
  createdAt: z.string(),
});
function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const recordInputSchema = z.strictObject({
  profileSlug: z.string(),
  url: z.string(),
  title: z.string().optional(),
  visitedAt: z.string().optional(),
});
const updateTitleInputSchema = z.strictObject({
  profileSlug: z.string(),
  url: z.string(),
  title: z.string(),
});
const bookmarkInputSchema = z.strictObject({
  profileSlug: z.string(),
  url: z.string(),
  title: z.string().optional(),
  createdAt: z.string().optional(),
});
const removeBookmarkInputSchema = z.strictObject({
  profileSlug: z.string(),
  url: z.string(),
});
const profileOnlySchema = z.strictObject({ profileSlug: z.string() });
const searchInputSchema = z.strictObject({
  profileSlug: z.string(),
  query: z.string(),
  limit: z.number().int().optional(),
});

function isValidProfileSlug(slug: string): boolean {
  return slug === DEFAULT_BROWSER_PROFILE_SLUG || isNamedBrowserProfileSlug(slug);
}

function normalizeTitle(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  return trimmed.length > MAX_TITLE_LENGTH ? trimmed.slice(0, MAX_TITLE_LENGTH) : trimmed;
}

function parseTimestamp(value: string | undefined, now: () => Date): string | null {
  if (value === undefined) return now().toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function newestFirstHistory(entries: readonly BrowserHistoryEntry[]): BrowserHistoryEntry[] {
  const newestFirst: BrowserHistoryEntry[] = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry) newestFirst.push(entry);
  }
  return newestFirst;
}

function pickPositiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function compareRecencyDescUrlAsc(
  a: { url: string; at: string },
  b: { url: string; at: string },
): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1;
  if (a.url < b.url) return -1;
  return a.url > b.url ? 1 : 0;
}

export function createBrowserHistoryStore(userData: string, options?: BrowserHistoryStoreOptions) {
  const file = path.join(userData, "browser-history.json");
  const now = options?.now ?? (() => new Date());
  const maxEntries = pickPositiveInt(
    options?.maxEntriesPerProfile,
    BROWSER_HISTORY_MAX_ENTRIES_PER_PROFILE,
  );
  const maxBookmarks = pickPositiveInt(
    options?.maxBookmarksPerProfile,
    BROWSER_BOOKMARK_MAX_ENTRIES_PER_PROFILE,
  );
  let writer = Promise.resolve();

  async function backupCorruptFile(corruptRaw: string): Promise<void> {
    try {
      // Re-check before renaming: a concurrent writer may already have
      // replaced the corrupt file with a valid one, which must not be
      // backed up (and lost) as if it were the corrupt content.
      const current = await readFile(file, "utf8").catch(() => null);
      if (current !== corruptRaw) return;
      const backup = `${file}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}.json`;
      await rename(file, backup);
    } catch {
      // Best effort: the in-memory fallback is empty either way, and the next
      // persist replaces the corrupt file atomically.
    }
  }

  function parseSection<T extends { profileSlug: string }>(
    value: unknown,
    schema: z.ZodType<T>,
    slug: string,
  ): T[] {
    if (!Array.isArray(value)) return [];
    const entries: T[] = [];
    for (const row of value) {
      const parsed = schema.safeParse(row);
      if (parsed.success) {
        parsed.data.profileSlug = slug;
        entries.push(parsed.data);
      }
    }
    return entries;
  }

  // Corruption is a per-section failure domain: an unreadable file or unknown
  // version backs the file up and loads empty; a corrupt section loads empty
  // for that section only, keeping sibling sections (e.g. bookmarks) intact.
  async function load(): Promise<Map<string, ProfileData>> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      await backupCorruptFile(raw);
      return new Map();
    }
    if (
      !isRecordValue(parsedJson) ||
      parsedJson.version !== 1 ||
      !isRecordValue(parsedJson.profiles)
    ) {
      await backupCorruptFile(raw);
      return new Map();
    }
    const profiles = new Map<string, ProfileData>();
    for (const [slug, data] of Object.entries(parsedJson.profiles)) {
      if (!isValidProfileSlug(slug) || !isRecordValue(data)) continue;
      profiles.set(slug, {
        history: parseSection(data.history, historyEntrySchema, slug),
        bookmarks: parseSection(data.bookmarks, bookmarkEntrySchema, slug),
      });
    }
    return profiles;
  }

  async function persist(profiles: Map<string, ProfileData>): Promise<boolean> {
    const temp = `${file}.${randomUUID()}`;
    try {
      await writeFile(
        temp,
        JSON.stringify({ version: 1, profiles: Object.fromEntries(profiles) }),
        { mode: 0o600 },
      );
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

  async function loadOrNull(): Promise<Map<string, ProfileData> | null> {
    try {
      return await load();
    } catch {
      return null;
    }
  }

  function profileFor(profiles: Map<string, ProfileData>, slug: string): ProfileData {
    let data = profiles.get(slug);
    if (!data) {
      data = { history: [], bookmarks: [] };
      profiles.set(slug, data);
    }
    return data;
  }

  function parseRecordableUrl(value: string): URL | null | "invalid" {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return "invalid";
    }
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  }

  async function recordEntry(input: unknown): Promise<BrowserHistoryRecordResult> {
    const parsed = recordInputSchema.safeParse(input);
    if (!parsed.success || !isValidProfileSlug(parsed.data.profileSlug)) {
      return { ok: false, code: "invalid" };
    }
    const visitedAt = parseTimestamp(parsed.data.visitedAt, now);
    if (!visitedAt) return { ok: false, code: "invalid" };
    const url = parseRecordableUrl(parsed.data.url);
    if (url === "invalid") return { ok: false, code: "invalid" };
    if (url === null) return { ok: true, entry: null };
    const { profileSlug } = parsed.data;
    const urlText = url.toString();
    const title = normalizeTitle(parsed.data.title);

    const profiles = await loadOrNull();
    if (!profiles) return { ok: false, code: "io" };
    const data = profileFor(profiles, profileSlug);
    const last = data.history[data.history.length - 1];
    let entry: BrowserHistoryEntry;
    if (last?.url === urlText) {
      // Consecutive duplicate, or the title arriving right after navigation:
      // fold into the same entry instead of appending a second one.
      entry = {
        ...last,
        title: title.length > 0 ? title : last.title,
        visitedAt,
      };
      data.history[data.history.length - 1] = entry;
    } else {
      entry = { profileSlug, url: urlText, title, visitedAt };
      data.history.push(entry);
      if (data.history.length > maxEntries) {
        data.history = data.history.slice(-maxEntries);
      }
    }
    const saved = await persist(profiles);
    if (!saved) return { ok: false, code: "io" };
    return { ok: true, entry };
  }

  async function updateTitleEntry(input: unknown): Promise<BrowserHistoryRecordResult> {
    const parsed = updateTitleInputSchema.safeParse(input);
    if (!parsed.success || !isValidProfileSlug(parsed.data.profileSlug)) {
      return { ok: false, code: "invalid" };
    }
    const title = normalizeTitle(parsed.data.title);
    if (title.length === 0) return { ok: false, code: "invalid" };
    const url = parseRecordableUrl(parsed.data.url);
    if (url === "invalid") return { ok: false, code: "invalid" };
    if (url === null) return { ok: true, entry: null };
    const { profileSlug } = parsed.data;
    const urlText = url.toString();

    const profiles = await loadOrNull();
    if (!profiles) return { ok: false, code: "io" };
    const data = profileFor(profiles, profileSlug);
    let entry: BrowserHistoryEntry | null = null;
    for (let index = data.history.length - 1; index >= 0; index--) {
      if (data.history[index]?.url === urlText) {
        entry = { ...data.history[index], title };
        data.history[index] = entry;
        break;
      }
    }
    if (!entry) {
      entry = { profileSlug, url: urlText, title, visitedAt: now().toISOString() };
      data.history.push(entry);
      if (data.history.length > maxEntries) {
        data.history = data.history.slice(-maxEntries);
      }
    }
    const saved = await persist(profiles);
    if (!saved) return { ok: false, code: "io" };
    return { ok: true, entry };
  }

  async function readProfile(input: unknown): Promise<{ slug: string; data: ProfileData }> {
    const parsed = profileOnlySchema.safeParse(input);
    if (!parsed.success || !isValidProfileSlug(parsed.data.profileSlug)) {
      throw new Error("Invalid browser history profile");
    }
    const profiles = await load();
    const slug = parsed.data.profileSlug;
    return { slug, data: profiles.get(slug) ?? { history: [], bookmarks: [] } };
  }

  async function addBookmarkEntry(input: unknown): Promise<BrowserBookmarkAddResult> {
    const parsed = bookmarkInputSchema.safeParse(input);
    if (!parsed.success || !isValidProfileSlug(parsed.data.profileSlug)) {
      return { ok: false, code: "invalid" };
    }
    const createdAt = parseTimestamp(parsed.data.createdAt, now);
    if (!createdAt) return { ok: false, code: "invalid" };
    const url = parseRecordableUrl(parsed.data.url);
    if (url === "invalid" || url === null) return { ok: false, code: "invalid" };
    const { profileSlug } = parsed.data;
    const urlText = url.toString();
    const title = normalizeTitle(parsed.data.title);

    const profiles = await loadOrNull();
    if (!profiles) return { ok: false, code: "io" };
    const data = profileFor(profiles, profileSlug);
    const existingIndex = data.bookmarks.findIndex((row) => row.url === urlText);
    let bookmark: BrowserBookmarkEntry;
    if (existingIndex >= 0) {
      const existing = data.bookmarks[existingIndex];
      bookmark = {
        ...existing,
        title: title.length > 0 ? title : existing.title,
        createdAt,
      };
      data.bookmarks.splice(existingIndex, 1);
      data.bookmarks.push(bookmark);
    } else {
      if (data.bookmarks.length >= maxBookmarks) {
        return { ok: false, code: "limit" };
      }
      bookmark = { profileSlug, url: urlText, title, createdAt };
      data.bookmarks.push(bookmark);
    }
    const saved = await persist(profiles);
    if (!saved) return { ok: false, code: "io" };
    return { ok: true, bookmark };
  }

  async function removeBookmarkEntry(input: unknown): Promise<BrowserBookmarkRemoveResult> {
    const parsed = removeBookmarkInputSchema.safeParse(input);
    if (!parsed.success || !isValidProfileSlug(parsed.data.profileSlug)) {
      return { ok: false, code: "invalid" };
    }
    const profiles = await loadOrNull();
    if (!profiles) return { ok: false, code: "io" };
    const data = profiles.get(parsed.data.profileSlug);
    if (!data) return { ok: false, code: "not_found" };
    const next = data.bookmarks.filter((row) => row.url !== parsed.data.url);
    if (next.length === data.bookmarks.length) return { ok: false, code: "not_found" };
    data.bookmarks = next;
    const saved = await persist(profiles);
    if (!saved) return { ok: false, code: "io" };
    return { ok: true };
  }

  async function removeProfileEntries(input: unknown): Promise<BrowserHistoryRemoveProfileResult> {
    const parsed = profileOnlySchema.safeParse(input);
    if (!parsed.success || !isValidProfileSlug(parsed.data.profileSlug)) {
      return { ok: false, code: "invalid" };
    }
    const profiles = await loadOrNull();
    if (!profiles) return { ok: false, code: "io" };
    profiles.delete(parsed.data.profileSlug);
    const saved = await persist(profiles);
    if (!saved) return { ok: false, code: "io" };
    return { ok: true };
  }

  async function clearHistoryEntries(input: unknown): Promise<BrowserHistoryClearResult> {
    const parsed = profileOnlySchema.safeParse(input);
    if (!parsed.success || !isValidProfileSlug(parsed.data.profileSlug)) {
      return { ok: false, code: "invalid" };
    }
    const profiles = await loadOrNull();
    if (!profiles) return { ok: false, code: "io" };
    const data = profiles.get(parsed.data.profileSlug);
    if (data) data.history = [];
    const saved = await persist(profiles);
    if (!saved) return { ok: false, code: "io" };
    return { ok: true };
  }

  return {
    record(input: unknown): Promise<BrowserHistoryRecordResult> {
      return enqueue(() => recordEntry(input));
    },
    updateTitle(input: unknown): Promise<BrowserHistoryRecordResult> {
      return enqueue(() => updateTitleEntry(input));
    },
    addBookmark(input: unknown): Promise<BrowserBookmarkAddResult> {
      return enqueue(() => addBookmarkEntry(input));
    },
    removeBookmark(input: unknown): Promise<BrowserBookmarkRemoveResult> {
      return enqueue(() => removeBookmarkEntry(input));
    },
    clearHistory(input: unknown): Promise<BrowserHistoryClearResult> {
      return enqueue(() => clearHistoryEntries(input));
    },
    removeProfile(input: unknown): Promise<BrowserHistoryRemoveProfileResult> {
      return enqueue(() => removeProfileEntries(input));
    },
    async listHistory(input: unknown): Promise<BrowserHistoryEntry[]> {
      const { data } = await readProfile(input);
      return newestFirstHistory(data.history);
    },
    async search(input: unknown): Promise<BrowserHistoryEntry[]> {
      const parsed = searchInputSchema.safeParse(input);
      if (!parsed.success || !isValidProfileSlug(parsed.data.profileSlug)) {
        throw new Error("Invalid browser history search");
      }
      const query = parsed.data.query.trim().toLowerCase();
      if (query.length === 0) return [];
      const limit =
        parsed.data.limit !== undefined ? Math.min(50, Math.max(1, parsed.data.limit)) : 8;
      const { data } = await readProfile({ profileSlug: parsed.data.profileSlug });
      return data.history
        .filter(
          (entry) =>
            entry.url.toLowerCase().includes(query) || entry.title.toLowerCase().includes(query),
        )
        .sort((a, b) =>
          compareRecencyDescUrlAsc(
            { url: a.url, at: a.visitedAt },
            { url: b.url, at: b.visitedAt },
          ),
        )
        .slice(0, limit);
    },
    async listBookmarks(input: unknown): Promise<BrowserBookmarkEntry[]> {
      const { data } = await readProfile(input);
      return [...data.bookmarks].sort((a, b) =>
        compareRecencyDescUrlAsc({ url: a.url, at: a.createdAt }, { url: b.url, at: b.createdAt }),
      );
    },
  };
}

export type BrowserHistoryStore = ReturnType<typeof createBrowserHistoryStore>;

export interface BrowserHistoryIpcDeps {
  store: BrowserHistoryStore;
  /** True only for senders that are registered Electron host windows. */
  isSenderAllowed: (sender: unknown) => boolean;
  /** True for `default` and slugs present in the browser profile catalog. */
  isSlugAllowed: (slug: string) => Promise<boolean>;
}

function readHistoryProfileSlug(input: unknown): string | null {
  if (!isRecordValue(input)) return null;
  const slug = input.profileSlug;
  return typeof slug === "string" && isValidProfileSlug(slug) ? slug : null;
}

/**
 * IPC boundary for the history store: every call requires a host-window
 * sender and a profile slug that exists in the catalog (default always
 * valid). Rejected mutations return `invalid` without touching the store;
 * rejected reads throw so the renderer surfaces a visible failure.
 */
export function createBrowserHistoryIpcHandlers(deps: BrowserHistoryIpcDeps) {
  async function authorize(sender: unknown, input: unknown): Promise<boolean> {
    if (!deps.isSenderAllowed(sender)) return false;
    const slug = readHistoryProfileSlug(input);
    if (!slug) return false;
    return deps.isSlugAllowed(slug);
  }

  const invalid = { ok: false, code: "invalid" } as const;

  return {
    async record(sender: unknown, input: unknown): Promise<BrowserHistoryRecordResult> {
      return (await authorize(sender, input)) ? deps.store.record(input) : invalid;
    },
    async updateTitle(sender: unknown, input: unknown): Promise<BrowserHistoryRecordResult> {
      return (await authorize(sender, input)) ? deps.store.updateTitle(input) : invalid;
    },
    async addBookmark(sender: unknown, input: unknown): Promise<BrowserBookmarkAddResult> {
      return (await authorize(sender, input)) ? deps.store.addBookmark(input) : invalid;
    },
    async removeBookmark(sender: unknown, input: unknown): Promise<BrowserBookmarkRemoveResult> {
      return (await authorize(sender, input)) ? deps.store.removeBookmark(input) : invalid;
    },
    async clearHistory(sender: unknown, input: unknown): Promise<BrowserHistoryClearResult> {
      return (await authorize(sender, input)) ? deps.store.clearHistory(input) : invalid;
    },
    async search(sender: unknown, input: unknown): Promise<BrowserHistoryEntry[]> {
      if (!(await authorize(sender, input))) {
        throw new Error("Browser history request rejected");
      }
      return deps.store.search(input);
    },
    async listBookmarks(sender: unknown, input: unknown): Promise<BrowserBookmarkEntry[]> {
      if (!(await authorize(sender, input))) {
        throw new Error("Browser history request rejected");
      }
      return deps.store.listBookmarks(input);
    },
  };
}
