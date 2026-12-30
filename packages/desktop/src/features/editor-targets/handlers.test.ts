import { describe, expect, test } from "vitest";
import { createEditorTargetHandlers } from "./handlers.js";
import type { EditorTarget, EditorTargetLaunchInput, EditorTargetRuntime } from "./target.js";

function createRecordingRuntime(): EditorTargetRuntime & { openedPaths: string[] } {
  const openedPaths: string[] = [];
  return {
    openedPaths,
    platform: "linux",
    env: {},
    pathExists: () => true,
    isAbsolutePath: (p) => p.startsWith("/"),
    listDirectory: () => [],
    expandHomePath: (p) => p,
    resolveCommand: () => "/usr/bin/code",
    spawnDetached: async () => {},
    openPath: async (targetPath) => {
      openedPaths.push(targetPath);
    },
    revealPath: () => {},
    loadIcon: async () => ({ kind: "symbol", name: "terminal" }),
    hasMacApplication: () => false,
    getMacApplicationBundle: () => null,
    openMacApplication: async () => {},
  };
}

function createRecordingTarget(
  id = "vscode",
): EditorTarget & { launches: EditorTargetLaunchInput[] } {
  const launches: EditorTargetLaunchInput[] = [];
  return {
    id,
    launches,
    describe: async () => ({
      id,
      label: "VS Code",
      kind: "editor",
      icon: { kind: "symbol", name: "terminal" },
    }),
    isInstalled: async () => true,
    launch: async (input) => {
      launches.push(input);
    },
  };
}

describe("editor target IPC handlers", () => {
  test("lists installed targets and forwards valid launch and default app requests", async () => {
    const runtime = createRecordingRuntime();
    const target = createRecordingTarget();
    const handlers = createEditorTargetHandlers({ runtime, targets: [target] });

    const listed = await handlers.listTargets({ workspacePath: "  /repo  " });
    expect(listed).toHaveLength(1);

    await handlers.openTarget({
      editorId: " vscode ",
      workspacePath: " /repo ",
      filePath: " /repo/src/index.ts ",
      line: 10,
      column: 2,
    });
    expect(target.launches).toEqual([
      {
        editorId: "vscode",
        workspacePath: "/repo",
        filePath: "/repo/src/index.ts",
        line: 10,
        column: 2,
      },
    ]);

    await handlers.openDefaultApp({ path: " /repo/README.md " });
    expect(runtime.openedPaths).toEqual(["/repo/README.md"]);
  });

  test("rejects malformed payloads before invoking runtime operations", async () => {
    const runtime = createRecordingRuntime();
    const target = createRecordingTarget();
    const handlers = createEditorTargetHandlers({ runtime, targets: [target] });

    await expect(handlers.listTargets({ workspacePath: "   " })).rejects.toThrow();
    await expect(handlers.openTarget({ editorId: "", workspacePath: "/repo" })).rejects.toThrow();
    await expect(
      handlers.openTarget({ editorId: "vscode", workspacePath: "/repo", line: 0 }),
    ).rejects.toThrow();
    await expect(handlers.openDefaultApp({ path: "" })).rejects.toThrow();
    expect(target.launches).toEqual([]);
    expect(runtime.openedPaths).toEqual([]);
  });
});
