import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { fetchQueryOptions } from "@/data/query";
import {
  accountAvatarQuery,
  fetchAccountAvatarUri,
  type AccountAvatarQueryInput,
  type AvatarSource,
} from "./avatar";

function createFakeHost(avatars: Record<string, { mimeType: string; data: string } | null>) {
  const requested: string[] = [];
  const source: AvatarSource = {
    getAccessAccountAvatar: async (accountId) => {
      requested.push(accountId);
      return {
        requestId: "r1",
        accountId,
        avatarRevision: "custom:1",
        avatar: avatars[accountId] ?? null,
      };
    },
  };
  return { source, requested };
}

describe("fetchAccountAvatarUri", () => {
  it("turns the host's image into a data URI", async () => {
    const host = createFakeHost({ alex: { mimeType: "image/png", data: "QUJD" } });

    expect(await fetchAccountAvatarUri(host.source, "alex")).toBe("data:image/png;base64,QUJD");
    expect(host.requested).toEqual(["alex"]);
  });

  it("answers null when the host no longer has an image", async () => {
    const host = createFakeHost({ alex: null });

    expect(await fetchAccountAvatarUri(host.source, "alex")).toBeNull();
  });
});

describe("reading an account's image through the query cache", () => {
  function read(
    host: ReturnType<typeof createFakeHost>,
    overrides: Partial<AccountAvatarQueryInput>,
  ) {
    const client = new QueryClient();
    const options = fetchQueryOptions(
      accountAvatarQuery({
        source: host.source,
        serverId: "host",
        accountId: "alex",
        revision: "custom:1",
        hostHasAccounts: true,
        ...overrides,
      }),
    );
    const observer = new QueryObserver(client, options);
    const stop = observer.subscribe(() => {});
    return { client, observer, options, stop };
  }

  it("asks the host once for the readers of one image", async () => {
    const host = createFakeHost({ alex: { mimeType: "image/png", data: "QUJD" } });
    const first = read(host, {});
    const second = new QueryObserver(first.client, first.options);
    const stopSecond = second.subscribe(() => {});

    await vi.waitFor(() => expect(second.getCurrentResult().isSuccess).toBe(true));

    expect(host.requested).toEqual(["alex"]);
    expect(second.getCurrentResult().data).toBe("data:image/png;base64,QUJD");
    first.stop();
    stopSecond();
  });

  it("asks again once the account has a new image", async () => {
    const host = createFakeHost({ alex: { mimeType: "image/png", data: "QUJD" } });
    const first = read(host, { revision: "custom:1" });
    await vi.waitFor(() => expect(first.observer.getCurrentResult().isSuccess).toBe(true));
    const next = new QueryObserver(
      first.client,
      fetchQueryOptions(
        accountAvatarQuery({
          source: host.source,
          serverId: "host",
          accountId: "alex",
          revision: "custom:2",
          hostHasAccounts: true,
        }),
      ),
    );
    const stopNext = next.subscribe(() => {});
    await vi.waitFor(() => expect(next.getCurrentResult().isSuccess).toBe(true));

    expect(host.requested).toEqual(["alex", "alex"]);
    first.stop();
    stopNext();
  });

  it.each([
    ["has no image of its own", { revision: null }],
    ["lives on a host without accounts", { hostHasAccounts: false }],
    ["has no connection to the host", { source: null }],
  ])("asks nothing for an account that %s", (_case, overrides) => {
    const host = createFakeHost({ alex: { mimeType: "image/png", data: "QUJD" } });
    const reader = read(host, overrides);

    expect(host.requested).toEqual([]);
    reader.stop();
  });
});
