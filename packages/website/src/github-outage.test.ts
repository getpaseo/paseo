import { afterEach, describe, expect, it, vi } from "vitest";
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

/** A GitHub that refuses or serves every request, and counts how often it is asked. */
function fakeGitHub() {
  const github = {
    requests: 0,
    respond: async (): Promise<Response> => new Response("rate limited", { status: 403 }),
    fetch: (async () => {
      github.requests += 1;
      return github.respond();
    }) as typeof fetch,
  };
  return github;
}

function websiteCache() {
  return { cache: memoryKv(), waitUntil: () => undefined };
}

afterEach(() => {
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

  it("asks again only after a cooldown, then recovers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const context = websiteCache();
    const github = fakeGitHub();

    await getReleaseChannels(context, github.fetch);
    await getReleaseChannels(context, github.fetch);
    expect(github.requests).toBe(1);

    github.respond = async () => Response.json(RELEASES);
    vi.advanceTimersByTime(61_000);

    const channels = await getReleaseChannels(context, github.fetch);
    expect(channels?.stable.version).toBe("1.2.3");
    expect(github.requests).toBe(2);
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
    expect(github.requests).toBe(2);
  });
});
