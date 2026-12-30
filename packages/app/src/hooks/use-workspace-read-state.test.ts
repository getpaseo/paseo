import { describe, expect, it } from "vitest";
import { resolveWorkspaceReadStateFlags } from "./use-workspace-read-state";

describe("resolveWorkspaceReadStateFlags", () => {
  it("derives attention clearing and mark-unread availability from statusBucket and host support", () => {
    expect(
      resolveWorkspaceReadStateFlags({ statusBucket: "done", supportsMarkUnread: true }),
    ).toEqual({
      hasClearableAttention: false,
      canMarkUnread: true,
    });
    expect(
      resolveWorkspaceReadStateFlags({ statusBucket: "done", supportsMarkUnread: false }),
    ).toEqual({
      hasClearableAttention: false,
      canMarkUnread: false,
    });
    expect(
      resolveWorkspaceReadStateFlags({ statusBucket: "attention", supportsMarkUnread: true }),
    ).toEqual({
      hasClearableAttention: true,
      canMarkUnread: false,
    });
    expect(
      resolveWorkspaceReadStateFlags({ statusBucket: "failed", supportsMarkUnread: true }),
    ).toEqual({
      hasClearableAttention: true,
      canMarkUnread: false,
    });
    expect(
      resolveWorkspaceReadStateFlags({ statusBucket: "running", supportsMarkUnread: true }),
    ).toEqual({
      hasClearableAttention: false,
      canMarkUnread: false,
    });
  });
});
