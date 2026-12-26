import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { hostQueryOptions } from "@/data/host-query";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import {
  accountAvatarQuery,
  fetchAccountAvatar,
  type AccountAvatarQueryInput,
  type AvatarSource,
} from "./avatar";

interface ServedAvatar {
  mimeType: string;
  data: string;
  revision: string;
}

/** A host serving whatever image each account has now, which a test can change between requests. */
function createFakeHost(initial: Record<string, ServedAvatar | null>) {
  const served = { ...initial };
  const requested: string[] = [];
  const source: AvatarSource = {
    getAccessAccountAvatar: async (accountId) => {
      requested.push(accountId);
      const current = served[accountId] ?? null;
      return {
        requestId: "r1",
        accountId,
        avatarRevision: current?.revision ?? null,
        avatar: current ? { mimeType: current.mimeType, data: current.data } : null,
      };
    },
  };
  return {
    source,
    requested,
    serve: (accountId: string, avatar: ServedAvatar | null) => {
      served[accountId] = avatar;
    },
  };
}

const FIRST: ServedAvatar = { mimeType: "image/png", data: "QUJD", revision: "custom:1" };
const SECOND: ServedAvatar = { mimeType: "image/jpeg", data: "REVG", revision: "custom:2" };

describe("fetchAccountAvatar", () => {
  it("turns the host's image into a data URI, with the revision it was served at", async () => {
    const host = createFakeHost({ alex: FIRST });

    expect(await fetchAccountAvatar(host.source, "alex")).toEqual({
      uri: "data:image/png;base64,QUJD",
      revision: "custom:1",
    });
    expect(host.requested).toEqual(["alex"]);
  });

  it("answers no image when the host no longer has one", async () => {
    const host = createFakeHost({ alex: null });

    expect(await fetchAccountAvatar(host.source, "alex")).toEqual({ uri: null, revision: null });
  });
});

describe("reading an account's image through the query cache", () => {
  function runtimeFor(source: AvatarSource | null): HostRuntimeStore {
    return {
      getClient: (id: string) => (id === "host" ? source : null),
      getSnapshot: (id: string) =>
        id === "host" && source ? { connectionStatus: "online" } : { connectionStatus: "offline" },
    } as unknown as HostRuntimeStore;
  }

  function reader(
    client: QueryClient,
    host: ReturnType<typeof createFakeHost>,
    overrides: Partial<AccountAvatarQueryInput> & { source?: AvatarSource | null } = {},
  ) {
    const { source = host.source, ...queryOverrides } = overrides;
    const observer = new QueryObserver(
      client,
      hostQueryOptions(
        accountAvatarQuery({
          serverId: "host",
          accountId: "alex",
          revision: "custom:1",
          hostHasAccounts: true,
          ...queryOverrides,
        }),
        runtimeFor(source),
      ),
    );
    const stop = observer.subscribe(() => {});
    const loaded = () => vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
    return { observer, stop, loaded, uri: () => observer.getCurrentResult().data?.uri ?? null };
  }

  it("asks the host once for readers that arrive together", async () => {
    const host = createFakeHost({ alex: FIRST });
    const client = new QueryClient();
    const devices = reader(client, host);
    const chat = reader(client, host);

    await chat.loaded();

    expect(host.requested).toEqual(["alex"]);
    expect(chat.uri()).toBe("data:image/png;base64,QUJD");
    devices.stop();
    chat.stop();
  });

  it("reuses a loaded image for a reader that arrives after the first one left", async () => {
    const host = createFakeHost({ alex: FIRST });
    const client = new QueryClient();
    const first = reader(client, host);
    await first.loaded();
    first.stop();

    const later = reader(client, host);
    await later.loaded();

    expect(later.uri()).toBe("data:image/png;base64,QUJD");
    expect(host.requested).toEqual(["alex"]);
    later.stop();
  });

  it("shows the new image once the account has one, not the previous one", async () => {
    const host = createFakeHost({ alex: FIRST });
    const client = new QueryClient();
    const before = reader(client, host, { revision: "custom:1" });
    await before.loaded();
    host.serve("alex", SECOND);

    const after = reader(client, host, { revision: "custom:2" });
    await after.loaded();

    expect(host.requested).toEqual(["alex", "alex"]);
    expect(before.uri()).toBe("data:image/png;base64,QUJD");
    expect(after.uri()).toBe("data:image/jpeg;base64,REVG");
    before.stop();
    after.stop();
  });

  it("does not keep an image the host has already replaced under the revision that asked for it", async () => {
    const host = createFakeHost({ alex: SECOND });
    const client = new QueryClient();
    // The row still names the old revision while the host already serves the new image.
    const stale = reader(client, host, { revision: "custom:1" });
    await stale.loaded();
    stale.stop();

    host.serve("alex", FIRST);
    const later = reader(client, host, { revision: "custom:1" });
    await vi.waitFor(() => expect(later.uri()).toBe("data:image/png;base64,QUJD"));

    expect(host.requested).toEqual(["alex", "alex"]);
    later.stop();
  });

  it.each([
    ["has no image of its own", { revision: null }],
    ["lives on a host without accounts", { hostHasAccounts: false }],
    ["has no connection to the host", { source: null }],
  ])("asks nothing for an account that %s", (_case, overrides) => {
    const host = createFakeHost({ alex: FIRST });
    const only = reader(new QueryClient(), host, overrides);

    expect(host.requested).toEqual([]);
    only.stop();
  });
});
