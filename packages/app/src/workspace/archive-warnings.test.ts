import { describe, expect, it } from "vitest";
import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";
import {
  buildWorkspaceArchiveWarningPrompt,
  describeWorkspaceArchiveWarning,
  inspectWorkspaceArchiveWarnings,
  type WorkspaceArchiveInspectClient,
} from "@/workspace/archive-warnings";

describe("describing a host's archive warning", () => {
  it("localizes running agents", () => {
    expect(
      describeWorkspaceArchiveWarning({
        code: "agents.running",
        params: { count: 2 },
        message: "2 agents are still running and will be stopped.",
      }),
    ).toBe("2 running agents will be stopped (Undo cannot resume a stopped turn)");
  });

  it("localizes uncommitted changes with their line counts", () => {
    expect(
      describeWorkspaceArchiveWarning({
        code: "worktree.uncommitted_changes",
        params: { files: 3, additions: 5, deletions: 1 },
        message: "3 files have uncommitted changes that will be deleted.",
      }),
    ).toBe("3 uncommitted files will be permanently deleted (5 added lines, 1 deleted line)");
    expect(
      describeWorkspaceArchiveWarning({
        code: "worktree.uncommitted_changes",
        params: { files: 1, additions: 0, deletions: 0 },
        message: "1 file has uncommitted changes that will be deleted.",
      }),
    ).toBe("1 uncommitted file will be permanently deleted");
  });

  it("localizes a non-empty folder", () => {
    expect(
      describeWorkspaceArchiveWarning({
        code: "directory.not_empty",
        params: { entries: 12 },
        message: "This workspace's folder contains 12 items that will be permanently deleted.",
      }),
    ).toBe("12 items in the folder will be permanently deleted");
  });

  it("localizes a failed check around the host's reason", () => {
    expect(
      describeWorkspaceArchiveWarning({ code: "check_failed", message: "git status timed out" }),
    ).toBe("Couldn't check this workspace: git status timed out");
  });

  it("shows the host's message for a code it does not know", () => {
    expect(
      describeWorkspaceArchiveWarning({
        code: "container.running",
        message: "Container api-dev is running and will be stopped.",
      }),
    ).toBe("Container api-dev is running and will be stopped.");
  });

  it("shows the host's message when a known code arrives without its counts", () => {
    expect(
      describeWorkspaceArchiveWarning({
        code: "agents.running",
        message: "Agents are still running and will be stopped.",
      }),
    ).toBe("Agents are still running and will be stopped.");
  });

  it("attributes a plugin warning to its plugin and shows its own message", () => {
    expect(
      describeWorkspaceArchiveWarning({
        code: "agents.running",
        params: { count: 1 },
        message: "Volume pgdata has 1.2 GB that is not saved to an image.",
        plugin: { id: "docker", name: "Docker" },
      }),
    ).toBe("Docker: Volume pgdata has 1.2 GB that is not saved to an image.");
  });
});

describe("the archive warning prompt", () => {
  it("asks nothing when no workspace has a warning", () => {
    expect(
      buildWorkspaceArchiveWarningPrompt({
        totalCount: 3,
        workspaces: [{ workspaceName: "clean", reasons: [] }],
      }),
    ).toBeNull();
  });

  it("names the one workspace and lists each warning on its own line", () => {
    expect(
      buildWorkspaceArchiveWarningPrompt({
        totalCount: 1,
        workspaces: [{ workspaceName: "feat", reasons: ["first", "second"] }],
      }),
    ).toEqual({
      title: 'Archive "feat"?',
      message: "first\nsecond",
      confirmLabel: "Archive",
      cancelLabel: "Cancel",
      destructive: true,
    });
  });

  it("lists the warned workspaces of a bulk archive under the total count", () => {
    expect(
      buildWorkspaceArchiveWarningPrompt({
        totalCount: 5,
        workspaces: [
          { workspaceName: "a", reasons: [] },
          { workspaceName: "c", reasons: ["dirty", "running"] },
          { workspaceName: "d", reasons: ["folder"] },
        ],
      }),
    ).toEqual({
      title: "Archive 5 workspaces?",
      message: "c: dirty, running\nd: folder",
      confirmLabel: "Archive",
      cancelLabel: "Cancel",
      destructive: true,
    });
  });
});

function hostAnswering(
  payload: Awaited<ReturnType<WorkspaceArchiveInspectClient["inspectWorkspaceArchive"]>>,
): WorkspaceArchiveInspectClient & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    asked,
    inspectWorkspaceArchive: async (workspaceIds) => {
      asked.push([...workspaceIds]);
      return payload;
    },
  };
}

const DIRTY: WorkspaceArchiveWarning = {
  code: "worktree.uncommitted_changes",
  params: { files: 1, additions: 1, deletions: 0 },
  message: "1 file has uncommitted changes that will be deleted.",
};

describe("inspecting an archive on the host", () => {
  it("asks once for the whole set and returns each workspace's warnings", async () => {
    const host = hostAnswering({
      requestId: "r",
      error: null,
      results: [
        { workspaceId: "w1", warnings: [DIRTY], error: null },
        { workspaceId: "w2", warnings: [], error: null },
      ],
    });

    const warnings = await inspectWorkspaceArchiveWarnings(host, ["w1", "w2"]);

    expect(host.asked).toEqual([["w1", "w2"]]);
    expect(warnings.get("w1")).toEqual([DIRTY]);
    expect(warnings.get("w2")).toEqual([]);
  });

  it("rejects with the host's error for the request", async () => {
    const host = hostAnswering({ requestId: "r", error: "Inspect failed", results: [] });
    await expect(inspectWorkspaceArchiveWarnings(host, ["w1"])).rejects.toThrow("Inspect failed");
  });

  it("rejects with the host's error for one workspace", async () => {
    const host = hostAnswering({
      requestId: "r",
      error: null,
      results: [{ workspaceId: "w1", warnings: [], error: "Workspace is already archived" }],
    });
    await expect(inspectWorkspaceArchiveWarnings(host, ["w1"])).rejects.toThrow(
      "Workspace is already archived",
    );
  });
});
