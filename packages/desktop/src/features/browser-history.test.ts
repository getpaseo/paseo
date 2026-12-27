import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  BROWSER_HISTORY_MAX_ENTRIES_PER_PROFILE,
  createBrowserHistoryIpcHandlers,
  createBrowserHistoryStore,
  type BrowserHistoryStore,
} from "./browser-history.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "browser-history-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function makeStore(options?: { maxEntriesPerProfile?: number }): BrowserHistoryStore {
  return createBrowserHistoryStore(directory, options);
}

async function recorded(store: BrowserHistoryStore, input: unknown) {
  const result = await store.record(input);
  if (!result.ok) throw new Error(`record failed: ${result.code}`);
  return result.entry;
}

test("records per profile and never exposes profile A entries to profile B", async () => {
  const store = makeStore();
  await recorded(store, {
    profileSlug: "default",
    url: "https://alpha.example/page",
    title: "Alpha",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await recorded(store, {
    profileSlug: "work",
    url: "https://beta.example/page",
    title: "Beta",
    visitedAt: "2026-12-27T10:01:00.000Z",
  });

  expect(await store.listHistory({ profileSlug: "default" })).toEqual([
    {
      profileSlug: "default",
      url: "https://alpha.example/page",
      title: "Alpha",
      visitedAt: "2026-12-27T10:00:00.000Z",
    },
  ]);
  expect(await store.listHistory({ profileSlug: "work" })).toEqual([
    {
      profileSlug: "work",
      url: "https://beta.example/page",
      title: "Beta",
      visitedAt: "2026-12-27T10:01:00.000Z",
    },
  ]);
  expect(
    (await store.search({ profileSlug: "work", query: "alpha" })).map((entry) => entry.url),
  ).toEqual([]);
  expect(
    (await store.search({ profileSlug: "default", query: "beta" })).map((entry) => entry.url),
  ).toEqual([]);

  const reopened = makeStore();
  expect(await reopened.listHistory({ profileSlug: "default" })).toHaveLength(1);
  expect(await reopened.listHistory({ profileSlug: "work" })).toHaveLength(1);
});

test("dedupes consecutive same URL+title and folds a late title into the same entry", async () => {
  const store = makeStore();
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/a",
    title: "",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/a",
    title: "",
    visitedAt: "2026-12-27T10:00:05.000Z",
  });
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/a",
    title: "Example A",
    visitedAt: "2026-12-27T10:00:09.000Z",
  });

  expect(await store.listHistory({ profileSlug: "default" })).toEqual([
    {
      profileSlug: "default",
      url: "https://example.com/a",
      title: "Example A",
      visitedAt: "2026-12-27T10:00:09.000Z",
    },
  ]);
});

test("updateTitle patches the most recent matching URL without duplicating or reordering", async () => {
  const store = makeStore();
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/first",
    title: "",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/second",
    title: "Second",
    visitedAt: "2026-12-27T10:01:00.000Z",
  });
  const updated = await store.updateTitle({
    profileSlug: "default",
    url: "https://example.com/first",
    title: "First (late)",
  });
  expect(updated).toEqual({
    ok: true,
    entry: {
      profileSlug: "default",
      url: "https://example.com/first",
      title: "First (late)",
      visitedAt: "2026-12-27T10:00:00.000Z",
    },
  });
  // listHistory is newest-first; the late title update does not reorder entries.
  expect(await store.listHistory({ profileSlug: "default" })).toEqual([
    {
      profileSlug: "default",
      url: "https://example.com/second",
      title: "Second",
      visitedAt: "2026-12-27T10:01:00.000Z",
    },
    {
      profileSlug: "default",
      url: "https://example.com/first",
      title: "First (late)",
      visitedAt: "2026-12-27T10:00:00.000Z",
    },
  ]);
});

test("skips about:blank, internal paseo://, and non-http(s) navigations", async () => {
  const store = makeStore();
  for (const url of [
    "about:blank",
    "paseo://app/settings",
    "data:text/html,<h1>x</h1>",
    "blob:https://example.com/123",
    "chrome://settings",
  ]) {
    expect(await store.record({ profileSlug: "default", url, title: "X" })).toEqual({
      ok: true,
      entry: null,
    });
  }
  expect(await store.listHistory({ profileSlug: "default" })).toEqual([]);
});

test("evicts oldest-first beyond the per-profile cap and documents the default cap", async () => {
  expect(BROWSER_HISTORY_MAX_ENTRIES_PER_PROFILE).toBe(500);
  const store = makeStore({ maxEntriesPerProfile: 3 });
  for (const [index, slug] of ["one", "two", "three", "four"].entries()) {
    await recorded(store, {
      profileSlug: "default",
      url: `https://${slug}.example/`,
      title: slug,
      visitedAt: `2026-12-27T10:0${index}:00.000Z`,
    });
  }
  expect((await store.listHistory({ profileSlug: "default" })).map((entry) => entry.url)).toEqual([
    "https://four.example/",
    "https://three.example/",
    "https://two.example/",
  ]);
});

test("search matches URL and title substrings, newest first, URL tie-break on equal timestamps", async () => {
  const store = makeStore();
  await recorded(store, {
    profileSlug: "default",
    url: "https://zeta.example/docs",
    title: "Zeta docs",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await recorded(store, {
    profileSlug: "default",
    url: "https://alpha.example/docs",
    title: "Alpha docs",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await recorded(store, {
    profileSlug: "default",
    url: "https://mid.example/other",
    title: "Docs deep dive",
    visitedAt: "2026-12-27T10:05:00.000Z",
  });

  expect(
    (await store.search({ profileSlug: "default", query: "DOCS" })).map((entry) => entry.url),
  ).toEqual([
    "https://mid.example/other",
    "https://alpha.example/docs",
    "https://zeta.example/docs",
  ]);
  expect(await store.search({ profileSlug: "default", query: "  " })).toEqual([]);
  expect(
    (await store.search({ profileSlug: "default", query: "docs", limit: 1 })).map(
      (entry) => entry.url,
    ),
  ).toEqual(["https://mid.example/other"]);
});

test("bookmarks add/list/remove are per profile, including the same URL in two profiles", async () => {
  const store = makeStore();
  const added = await store.addBookmark({
    profileSlug: "default",
    url: "https://example.com/shared",
    title: "Shared",
    createdAt: "2026-12-27T10:00:00.000Z",
  });
  expect(added).toEqual({
    ok: true,
    bookmark: {
      profileSlug: "default",
      url: "https://example.com/shared",
      title: "Shared",
      createdAt: "2026-12-27T10:00:00.000Z",
    },
  });
  expect(
    await store.addBookmark({
      profileSlug: "work",
      url: "https://example.com/shared",
      title: "Shared (work)",
      createdAt: "2026-12-27T10:02:00.000Z",
    }),
  ).toEqual({
    ok: true,
    bookmark: {
      profileSlug: "work",
      url: "https://example.com/shared",
      title: "Shared (work)",
      createdAt: "2026-12-27T10:02:00.000Z",
    },
  });

  // Re-adding in the same profile updates title/timestamp instead of duplicating.
  await store.addBookmark({
    profileSlug: "default",
    url: "https://example.com/shared",
    title: "Shared renamed",
    createdAt: "2026-12-27T10:03:00.000Z",
  });
  expect(await store.listBookmarks({ profileSlug: "default" })).toEqual([
    {
      profileSlug: "default",
      url: "https://example.com/shared",
      title: "Shared renamed",
      createdAt: "2026-12-27T10:03:00.000Z",
    },
  ]);

  expect(
    await store.removeBookmark({ profileSlug: "default", url: "https://example.com/shared" }),
  ).toEqual({ ok: true });
  expect(
    await store.removeBookmark({ profileSlug: "default", url: "https://example.com/shared" }),
  ).toEqual({ ok: false, code: "not_found" });
  expect(await store.listBookmarks({ profileSlug: "default" })).toEqual([]);
  expect(await store.listBookmarks({ profileSlug: "work" })).toEqual([
    {
      profileSlug: "work",
      url: "https://example.com/shared",
      title: "Shared (work)",
      createdAt: "2026-12-27T10:02:00.000Z",
    },
  ]);
});

test("clearHistory removes only that profile's history and keeps bookmarks and other profiles", async () => {
  const store = makeStore();
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/a",
    title: "A",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await recorded(store, {
    profileSlug: "work",
    url: "https://example.com/b",
    title: "B",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await store.addBookmark({
    profileSlug: "work",
    url: "https://example.com/b",
    title: "B",
    createdAt: "2026-12-27T10:00:00.000Z",
  });

  expect(await store.clearHistory({ profileSlug: "work" })).toEqual({ ok: true });
  expect(await store.listHistory({ profileSlug: "work" })).toEqual([]);
  expect(await store.listHistory({ profileSlug: "default" })).toHaveLength(1);
  expect(await store.listBookmarks({ profileSlug: "work" })).toHaveLength(1);
});

test("rejects invalid slugs, urls, timestamps, and unknown keys without writing", async () => {
  const store = makeStore();
  expect(
    await store.record({ profileSlug: "../escape", url: "https://example.com/", title: "X" }),
  ).toEqual({ ok: false, code: "invalid" });
  expect(await store.record({ profileSlug: "default", url: "not a url", title: "X" })).toEqual({
    ok: false,
    code: "invalid",
  });
  expect(
    await store.record({
      profileSlug: "default",
      url: "https://example.com/",
      title: "X",
      visitedAt: "not-a-date",
    }),
  ).toEqual({ ok: false, code: "invalid" });
  expect(
    await store.record({
      profileSlug: "default",
      url: "https://example.com/",
      title: "X",
      extra: true,
    }),
  ).toEqual({ ok: false, code: "invalid" });
  expect(await store.addBookmark({ profileSlug: "Bad Slug", url: "https://example.com/" })).toEqual(
    { ok: false, code: "invalid" },
  );
  expect(await store.listHistory({ profileSlug: "default" })).toEqual([]);
});

test("reports io when the persisted path is not a readable file instead of claiming success", async () => {
  const store = makeStore();
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/",
    title: "X",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await rm(path.join(directory, "browser-history.json"));
  await mkdir(path.join(directory, "browser-history.json"));
  expect(
    await store.record({ profileSlug: "default", url: "https://example.com/2", title: "Y" }),
  ).toEqual({ ok: false, code: "io" });
  await expect(store.listHistory({ profileSlug: "default" })).rejects.toThrow();
});

test("corrupt file falls back to an empty store with a backup instead of throwing forever", async () => {
  const store = makeStore();
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/",
    title: "X",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await writeFile(path.join(directory, "browser-history.json"), "{");

  expect(await store.listHistory({ profileSlug: "default" })).toEqual([]);
  expect(await store.search({ profileSlug: "default", query: "example" })).toEqual([]);
  expect(await store.listBookmarks({ profileSlug: "default" })).toEqual([]);
  expect(await store.clearHistory({ profileSlug: "default" })).toEqual({ ok: true });
  const names = await readdir(directory);
  expect(names.some((name) => name.startsWith("browser-history.json.corrupt-"))).toBe(true);

  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/after",
    title: "After",
    visitedAt: "2026-12-27T10:05:00.000Z",
  });
  expect(await store.listHistory({ profileSlug: "default" })).toHaveLength(1);
});

test("unknown persisted version falls back to empty with a backup", async () => {
  await writeFile(
    path.join(directory, "browser-history.json"),
    JSON.stringify({
      version: 99,
      profiles: {
        default: {
          history: [
            {
              profileSlug: "default",
              url: "https://example.com/",
              title: "X",
              visitedAt: "2026-12-27T10:00:00.000Z",
            },
          ],
          bookmarks: [],
        },
      },
    }),
  );
  const store = makeStore();
  expect(await store.listHistory({ profileSlug: "default" })).toEqual([]);
  const names = await readdir(directory);
  expect(names.some((name) => name.startsWith("browser-history.json.corrupt-"))).toBe(true);
});

test("a corrupt history section does not wipe valid bookmarks in the same file", async () => {
  await writeFile(
    path.join(directory, "browser-history.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        default: {
          history: "garbage",
          bookmarks: [
            {
              profileSlug: "default",
              url: "https://example.com/kept",
              title: "Kept",
              createdAt: "2026-12-27T10:00:00.000Z",
            },
          ],
        },
        work: {
          history: [
            {
              profileSlug: "work",
              url: "https://example.com/valid",
              title: "Valid",
              visitedAt: "2026-12-27T10:00:00.000Z",
            },
            { bogus: true },
          ],
          bookmarks: [],
        },
      },
    }),
  );
  const store = makeStore();
  expect(await store.listHistory({ profileSlug: "default" })).toEqual([]);
  expect(await store.listBookmarks({ profileSlug: "default" })).toEqual([
    {
      profileSlug: "default",
      url: "https://example.com/kept",
      title: "Kept",
      createdAt: "2026-12-27T10:00:00.000Z",
    },
  ]);
  expect((await store.listHistory({ profileSlug: "work" })).map((entry) => entry.url)).toEqual([
    "https://example.com/valid",
  ]);
});

test("bookmark cap rejects a new bookmark explicitly instead of evicting silently", async () => {
  const store = createBrowserHistoryStore(directory, { maxBookmarksPerProfile: 2 });
  for (const slug of ["one", "two"]) {
    await store.addBookmark({
      profileSlug: "default",
      url: `https://${slug}.example/`,
      title: slug,
      createdAt: "2026-12-27T10:00:00.000Z",
    });
  }
  expect(
    await store.addBookmark({
      profileSlug: "default",
      url: "https://three.example/",
      title: "three",
      createdAt: "2026-12-27T10:01:00.000Z",
    }),
  ).toEqual({ ok: false, code: "limit" });
  expect(await store.listBookmarks({ profileSlug: "default" })).toHaveLength(2);
  // Updating an existing bookmark at the cap still works.
  expect(
    await store.addBookmark({
      profileSlug: "default",
      url: "https://one.example/",
      title: "one renamed",
      createdAt: "2026-12-27T10:02:00.000Z",
    }),
  ).toEqual({
    ok: true,
    bookmark: {
      profileSlug: "default",
      url: "https://one.example/",
      title: "one renamed",
      createdAt: "2026-12-27T10:02:00.000Z",
    },
  });
});

test("removeProfile purges only that profile's history and bookmarks", async () => {
  const store = makeStore();
  await recorded(store, {
    profileSlug: "work",
    url: "https://example.com/w",
    title: "W",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await recorded(store, {
    profileSlug: "default",
    url: "https://example.com/d",
    title: "D",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  await store.addBookmark({
    profileSlug: "work",
    url: "https://example.com/w",
    title: "W",
    createdAt: "2026-12-27T10:00:00.000Z",
  });
  expect(await store.removeProfile({ profileSlug: "work" })).toEqual({ ok: true });
  expect(await store.listHistory({ profileSlug: "work" })).toEqual([]);
  expect(await store.listBookmarks({ profileSlug: "work" })).toEqual([]);
  expect(await store.listHistory({ profileSlug: "default" })).toHaveLength(1);
  expect(await store.removeProfile({ profileSlug: "work" })).toEqual({ ok: true });
  expect(await store.removeProfile({ profileSlug: "../escape" })).toEqual({
    ok: false,
    code: "invalid",
  });
});

test("ipc handlers reject untrusted senders and slugs outside the profile catalog", async () => {
  const store = makeStore();
  const GOOD_SENDER = { id: "host-window" };
  const handlers = createBrowserHistoryIpcHandlers({
    store,
    isSenderAllowed: (sender) => sender === GOOD_SENDER,
    isSlugAllowed: async (slug) => slug === "default" || slug === "work",
  });

  expect(
    await handlers.record(
      { id: "guest" },
      {
        profileSlug: "work",
        url: "https://example.com/a",
        title: "A",
      },
    ),
  ).toEqual({ ok: false, code: "invalid" });
  expect(
    await handlers.record(GOOD_SENDER, {
      profileSlug: "ghost",
      url: "https://example.com/a",
      title: "A",
    }),
  ).toEqual({ ok: false, code: "invalid" });
  expect(await store.listHistory({ profileSlug: "work" })).toEqual([]);
  expect(await store.listHistory({ profileSlug: "ghost" })).toEqual([]);

  const recordedResult = await handlers.record(GOOD_SENDER, {
    profileSlug: "work",
    url: "https://example.com/a",
    title: "A",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  expect(recordedResult.ok).toBe(true);
  expect(
    (await handlers.search(GOOD_SENDER, { profileSlug: "work", query: "example" })).map(
      (entry) => entry.url,
    ),
  ).toEqual(["https://example.com/a"]);
  expect(await handlers.search(GOOD_SENDER, { profileSlug: "default", query: "example" })).toEqual(
    [],
  );
  await expect(
    handlers.search({ id: "guest" }, { profileSlug: "work", query: "example" }),
  ).rejects.toThrow();
  await expect(
    handlers.search(GOOD_SENDER, { profileSlug: "ghost", query: "example" }),
  ).rejects.toThrow();
  expect(await handlers.clearHistory(GOOD_SENDER, { profileSlug: "ghost" })).toEqual({
    ok: false,
    code: "invalid",
  });
  expect(await handlers.clearHistory(GOOD_SENDER, { profileSlug: "work" })).toEqual({ ok: true });
  expect(await store.listHistory({ profileSlug: "work" })).toEqual([]);
});
