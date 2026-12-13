import { describe, expect, it } from "vitest";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import { render } from "../../output/render.js";
import { toWorkspaceRow, workspaceSchema } from "./shared.js";

function descriptor(status: WorkspaceDescriptorPayload["status"]): WorkspaceDescriptorPayload {
  return {
    id: "ws-1",
    projectId: "project-1",
    projectDisplayName: "paseo",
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

describe("workspace ls", () => {
  it("prints the status of each workspace, including waiting", () => {
    const output = render(
      { type: "list", data: [toWorkspaceRow(descriptor("waiting"))], schema: workspaceSchema },
      { format: "table", noColor: true },
    );
    expect(output).toMatch(/STATUS/);
    expect(output).toMatch(/waiting/);
  });
});
