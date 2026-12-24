import { WorkspaceDescriptorPayloadSchema } from "@getpaseo/protocol/messages";
import { normalizeWorkspaceDescriptor } from "@/stores/session-store";
import { createSidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";
import { describe, expect, it } from "vitest";
import { resolveWorkspaceReadStateFlags } from "./use-workspace-read-state";

describe("resolveWorkspaceReadStateFlags", () => {
  it.each([false, true])(
    "carries hasReadAgent=%s from a done workspace to its menu",
    (hasReadAgent) => {
      const payload = WorkspaceDescriptorPayloadSchema.parse({
        id: "sample",
        name: "Sample",
        projectId: "alpha",
        projectDisplayName: "Alpha",
        projectRootPath: "/alpha",
        workspaceDirectory: "/alpha/sample",
        projectKind: "git",
        workspaceKind: "worktree",
        status: "done",
        activityAt: null,
        statusEnteredAt: null,
        archivingAt: null,
        diffStat: null,
        scripts: [],
        hasReadAgent,
      });
      const row = createSidebarWorkspaceEntry({
        serverId: "test",
        workspace: normalizeWorkspaceDescriptor(payload),
      });
      expect(
        resolveWorkspaceReadStateFlags({ ...row, supportsMarkUnread: true }).canMarkUnread,
      ).toBe(hasReadAgent);
    },
  );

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
