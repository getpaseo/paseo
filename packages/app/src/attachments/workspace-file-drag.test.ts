import { describe, expect, it } from "vitest";
import { createWorkspaceFileAttachment } from "./workspace-file";
import { resolveWorkspaceFileDrop, type WorkspaceFileDragPayload } from "./workspace-file-drag";

function payload(overrides?: Partial<WorkspaceFileDragPayload>): WorkspaceFileDragPayload {
  return {
    kind: "workspace-file",
    serverId: "server-1",
    workspaceId: "workspace-1",
    path: "src/app.ts",
    selection: { kind: "line_range", startLine: 12, endLine: 24 },
    ...overrides,
  };
}

describe("resolveWorkspaceFileDrop", () => {
  it("resolves workspace file attachments for matching server and workspace", () => {
    const dragged = payload();
    expect(
      resolveWorkspaceFileDrop({
        payload: dragged,
        serverId: "server-1",
        workspaceId: "workspace-1",
      }),
    ).toEqual(
      createWorkspaceFileAttachment({
        path: "src/app.ts",
        selection: { kind: "line_range", startLine: 12, endLine: 24 },
      }),
    );
  });

  it("normalizes leading ./ prefixes for whole-file drops", () => {
    expect(
      resolveWorkspaceFileDrop({
        payload: payload({ path: "./src/index.ts", selection: { kind: "whole_file" } }),
        serverId: "server-1",
        workspaceId: "workspace-1",
      }),
    ).toEqual({
      kind: "workspace_file",
      path: "src/index.ts",
      selection: { kind: "whole_file" },
    });
  });

  it("rejects drops from another server or workspace", () => {
    const dragged = payload();
    expect(
      resolveWorkspaceFileDrop({
        payload: dragged,
        serverId: "server-1",
        workspaceId: "workspace-2",
      }),
    ).toBeNull();
    expect(
      resolveWorkspaceFileDrop({
        payload: dragged,
        serverId: "server-2",
        workspaceId: "workspace-1",
      }),
    ).toBeNull();
  });

  it("rejects empty paths and invalid line ranges", () => {
    expect(
      resolveWorkspaceFileDrop({
        payload: payload({ path: "   " }),
        serverId: "server-1",
        workspaceId: "workspace-1",
      }),
    ).toBeNull();
    expect(
      resolveWorkspaceFileDrop({
        payload: payload({ selection: { kind: "line_range", startLine: 24, endLine: 12 } }),
        serverId: "server-1",
        workspaceId: "workspace-1",
      }),
    ).toBeNull();
  });
});
