import { afterEach, describe, expect, it } from "vitest";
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

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function forbidNetwork() {
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    requests.push(String(input));
    throw new Error(`Unexpected outbound fetch during page view: ${String(input)}`);
  }) as typeof fetch;
  return requests;
}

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

  it("serves the KV snapshot regardless of age without calling GitHub or scheduling background work", async () => {
    const requests = forbidNetwork();
    const background: Promise<unknown>[] = [];
    const kv = memoryKv();
    await kv.put(CONTRIBUTORS_CACHE_KEY, JSON.stringify({ fetchedAt: 1, value: SAMPLE }));

    const result = await loadContributors({
      cache: kv,
      waitUntil: (promise) => {
        background.push(promise);
      },
    });
    expect(result).toEqual(SAMPLE);
    expect(background).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("returns null without background work or outbound fetch when KV is missing, empty, or malformed", async () => {
    const requests = forbidNetwork();
    const background: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => {
      background.push(promise);
    };

    expect(await loadContributors({ cache: null, waitUntil })).toBeNull();

    const kv = memoryKv();
    expect(await loadContributors({ cache: kv, waitUntil })).toBeNull();

    await kv.put(CONTRIBUTORS_CACHE_KEY, JSON.stringify({ fetchedAt: Date.now(), value: {} }));
    expect(await loadContributors({ cache: kv, waitUntil })).toBeNull();

    expect(background).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });
});
