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

  it("prints No project and managed isolation for projectless workspaces", () => {
    const projectless = {
      ...descriptor("done"),
      id: "wks_1234567890abcdef",
      projectId: null,
      projectDisplayName: null,
      projectRootPath: null,
      projectKind: null,
      workspaceKind: "directory" as const,
      workspaceDirectory: "/tmp/paseo-home/workspaces/wks_1234567890abcdef",
      name: "No project task",
    } as WorkspaceDescriptorPayload;
    const output = render(
      { type: "list", data: [toWorkspaceRow(projectless)], schema: workspaceSchema },
      { format: "table", noColor: true },
    );
    expect(output).toMatch(/No project/);
    expect(output).toMatch(/managed/);
  });

  it("keeps managed isolation for projectless workspaces after git init reconciles workspaceKind to local_checkout", () => {
    const initialized = {
      ...descriptor("done"),
      id: "wks_1234567890abcdef",
      projectId: null,
      projectDisplayName: null,
      projectRootPath: null,
      projectKind: null,
      workspaceKind: "local_checkout" as const,
      workspaceDirectory: "/tmp/paseo-home/workspaces/wks_1234567890abcdef",
      name: "Initialized standalone task",
    } as WorkspaceDescriptorPayload;
    const output = render(
      { type: "list", data: [toWorkspaceRow(initialized)], schema: workspaceSchema },
      { format: "table", noColor: true },
    );
    expect(output).toMatch(/No project/);
    expect(output).toMatch(/managed/);
  });
});
