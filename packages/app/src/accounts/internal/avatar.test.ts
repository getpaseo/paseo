import { describe, expect, it } from "vitest";
import { accountAvatarQueryKey, fetchAccountAvatarUri, type AvatarSource } from "./avatar";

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

describe("accountAvatarQueryKey", () => {
  it("names a new image by its revision, so a change is a new entry", () => {
    expect(accountAvatarQueryKey("host", "alex", "custom:1")).not.toEqual(
      accountAvatarQueryKey("host", "alex", "custom:2"),
    );
    expect(accountAvatarQueryKey("host", "alex", "custom:1")).not.toEqual(
      accountAvatarQueryKey("other", "alex", "custom:1"),
    );
  });
});
