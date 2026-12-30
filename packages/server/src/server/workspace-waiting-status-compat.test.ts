import { describe, expect, test } from "vitest";
import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "./messages.js";
import { workspaceStatusForClient } from "./workspace-waiting-status-compat.js";

function descriptor(status: WorkspaceDescriptorPayload["status"]): WorkspaceDescriptorPayload {
  return {
    id: "ws-1",
    projectId: "proj-1",
    projectDisplayName: "repo",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status,
    statusEnteredAt: null,
    activityAt: null,
  } as WorkspaceDescriptorPayload;
}

const upsert = (status: WorkspaceDescriptorPayload["status"]): SessionOutboundMessage => ({
  type: "workspace_update",
  payload: { kind: "upsert", workspace: descriptor(status) },
});

describe("workspaceStatusForClient", () => {
  test("an older app gets running in a live workspace update", () => {
    expect(workspaceStatusForClient(upsert("waiting"), false)).toEqual(upsert("running"));
  });

  test("an older app gets running in the workspace list", () => {
    const message: SessionOutboundMessage = {
      type: "fetch_workspaces_response",
      payload: {
        requestId: "r1",
        entries: [descriptor("waiting"), descriptor("done")],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      },
    } as SessionOutboundMessage;
    const result = workspaceStatusForClient(message, false);
    expect(
      result.type === "fetch_workspaces_response" && result.payload.entries.map((e) => e.status),
    ).toEqual(["running", "done"]);
  });

  test("a current app gets waiting unchanged", () => {
    const message = upsert("waiting");
    expect(workspaceStatusForClient(message, true)).toBe(message);
  });

  test("other statuses pass through for an older app", () => {
    const message = upsert("attention");
    expect(workspaceStatusForClient(message, false)).toEqual(message);
  });
});
