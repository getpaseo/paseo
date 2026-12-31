import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTRIBUTORS_CACHE_KEY, loadContributors } from "./contributors";
import { getReleaseChannels } from "./latest-release";
import { memoryKv } from "./memory-kv.fixture";
import { loadStarCount } from "./stars";

const RELEASES = [
  {
    tag_name: "v1.2.3",
    prerelease: false,
    draft: false,
    assets: [
      { name: "Paseo-1.2.3-arm64.dmg" },
      { name: "Paseo-x86_64.AppImage" },
      { name: "Paseo-Setup-1.2.3-x64.exe" },
    ],
  },
];

const NIGHTLY = "1.2.4-nightly.20261224.1";
const NIGHTLY_WITH_RECORD = {
  tag_name: `v${NIGHTLY}`,
  prerelease: true,
  draft: false,
  assets: [{ name: `Paseo-${NIGHTLY}-android.apk` }, { name: "nightly.json" }],
};

/** A GitHub that refuses or serves every request, and remembers what it was asked. */
function fakeGitHub() {
  const github = {
    requests: [] as { url: string; signal: AbortSignal | null | undefined }[],
    respond: async (_url: string): Promise<Response> =>
      new Response("rate limited", { status: 403 }),
    fetch: (async (url: string, init?: RequestInit) => {
      github.requests.push({ url, signal: init?.signal });
      return github.respond(url);
    }) as typeof fetch,
  };
  return github;
}

function websiteCache() {
  const background: Promise<unknown>[] = [];
  return {
    cache: memoryKv(),
    background,
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
  };
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

describe("a cold cache while GitHub is unavailable", () => {
  it.each([
    ["rate limited", async () => new Response("rate limited", { status: 403 })],
    ["erroring", async () => new Response("unavailable", { status: 503 })],
    [
      "unreachable",
      async (): Promise<Response> => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("reports no release instead of failing when GitHub is %s", async (_, respond) => {
    const github = fakeGitHub();
    github.respond = respond;

    await expect(getReleaseChannels(websiteCache(), github.fetch)).resolves.toBeNull();
  });

  it("reports no star count instead of failing", async () => {
    await expect(loadStarCount(websiteCache(), fakeGitHub().fetch)).resolves.toBeNull();
  });

  it("serves contributors solely from KV without contacting GitHub or scheduling background refreshes", async () => {
    const github = fakeGitHub();
    globalThis.fetch = github.fetch;

    const context = websiteCache();
    await expect(loadContributors(context)).resolves.toBeNull();
    expect(context.background).toHaveLength(0);
    expect(github.requests).toHaveLength(0);

    const snapshot = {
      total: 612,
      shown: [
        {
          login: "luoph",
          avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4&s=96",
          htmlUrl: "https://github.com/luoph",
        },
      ],
    };
    await context.cache.put(
      CONTRIBUTORS_CACHE_KEY,
      JSON.stringify({ fetchedAt: 0, value: snapshot }),
    );
    await expect(loadContributors(context)).resolves.toEqual(snapshot);
    expect(context.background).toHaveLength(0);
    expect(github.requests).toHaveLength(0);
  });

  it("asks again only after a cooldown, then recovers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const context = websiteCache();
    const github = fakeGitHub();

    await getReleaseChannels(context, github.fetch);
    await getReleaseChannels(context, github.fetch);
    expect(github.requests).toHaveLength(1);

    github.respond = async () => Response.json(RELEASES);
    vi.advanceTimersByTime(61_000);

    const channels = await getReleaseChannels(context, github.fetch);
    expect(channels?.stable.version).toBe("1.2.3");
    expect(github.requests).toHaveLength(2);
  });
});

describe("an outdated release cache while GitHub is unavailable", () => {
  it("keeps serving the cached release without asking on every request", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const context = websiteCache();
    const github = fakeGitHub();
    github.respond = async () => Response.json(RELEASES);
    await getReleaseChannels(context, github.fetch);

    github.respond = async () => new Response("rate limited", { status: 403 });
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);

    for (let request = 0; request < 2; request++) {
      const channels = await getReleaseChannels(context, github.fetch);
      expect(channels?.stable.version).toBe("1.2.3");
    }
    expect(github.requests).toHaveLength(2);
  });
});

describe("a nightly record that does not arrive", () => {
  it("keeps the stable release, within the deadline of the release list", async () => {
    const github = fakeGitHub();
    github.respond = async (url) => {
      if (url.endsWith("/nightly.json")) throw new DOMException("timed out", "TimeoutError");
      return Response.json([NIGHTLY_WITH_RECORD, ...RELEASES]);
    };

    const channels = await getReleaseChannels(websiteCache(), github.fetch);

    expect(channels?.stable.version).toBe("1.2.3");
    expect(channels?.nightly?.android).toBe(NIGHTLY);
    const [list, record] = github.requests;
    expect(record.url).toContain(`/v${NIGHTLY}/nightly.json`);
    expect(record.signal).toBe(list.signal);
  });
});
