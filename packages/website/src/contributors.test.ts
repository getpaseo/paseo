import { describe, expect, it } from "vitest";
import {
  CONTRIBUTORS_CACHE_KEY,
  isContributors,
  loadContributors,
  sizedAvatarUrl,
} from "./contributors";
import { memoryKv } from "./memory-kv.fixture";

const SAMPLE = {
  total: 612,
  shown: [
    {
      login: "luoph",
      avatarUrl: "https://avatars.githubusercontent.com/u/100?v=4&s=96",
      htmlUrl: "https://github.com/luoph",
    },
  ],
};

describe("contributors", () => {
  it("validates contributor payloads", () => {
    expect(isContributors(SAMPLE)).toBe(true);
    expect(isContributors({ total: 1, shown: [{ login: "luoph" }] })).toBe(false);
    expect(isContributors(null)).toBe(false);
  });

  it("sizes avatar URLs to 96px while preserving existing params", () => {
    expect(sizedAvatarUrl("https://avatars.githubusercontent.com/u/100?v=4")).toBe(
      "https://avatars.githubusercontent.com/u/100?v=4&s=96",
    );
    expect(sizedAvatarUrl("https://avatars.githubusercontent.com/u/100?v=4&s=400")).toBe(
      "https://avatars.githubusercontent.com/u/100?v=4&s=96",
    );
  });

  it("serves the KV snapshot regardless of age without calling GitHub", async () => {
    const kv = memoryKv();
    await kv.put(CONTRIBUTORS_CACHE_KEY, JSON.stringify({ fetchedAt: 1, value: SAMPLE }));

    const result = await loadContributors({ cache: kv, waitUntil: () => undefined });
    expect(result).toEqual(SAMPLE);
  });

  it("returns null when KV is missing, empty, or malformed", async () => {
    expect(await loadContributors({ cache: null, waitUntil: () => undefined })).toBeNull();

    const kv = memoryKv();
    expect(await loadContributors({ cache: kv, waitUntil: () => undefined })).toBeNull();

    await kv.put(CONTRIBUTORS_CACHE_KEY, JSON.stringify({ fetchedAt: Date.now(), value: {} }));
    expect(await loadContributors({ cache: kv, waitUntil: () => undefined })).toBeNull();
  });
});
