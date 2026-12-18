import { describe, expect, test, vi } from "vitest";
import { createEditorTargetHandlers } from "./handlers.js";
import type { EditorTarget, EditorTargetRuntime } from "./target.js";

function createFakeRuntime(): EditorTargetRuntime {
  return {
    platform: "linux",
    env: {},
    pathExists: () => true,
    isAbsolutePath: (p) => p.startsWith("/"),
    listDirectory: () => [],
    expandHomePath: (p) => p,
    resolveCommand: () => "/usr/bin/code",
    spawnDetached: vi.fn(async () => {}),
    openPath: vi.fn(async () => {}),
    revealPath: vi.fn(),
    loadIcon: async () => ({ kind: "symbol", name: "terminal" }),
    hasMacApplication: () => false,
    getMacApplicationBundle: () => null,
    openMacApplication: vi.fn(async () => {}),
  };
}

function createFakeTarget(id = "vscode"): EditorTarget & { launch: ReturnType<typeof vi.fn> } {
  return {
    id,
    describe: async () => ({
      id,
      label: "VS Code",
      kind: "editor",
      icon: { kind: "symbol", name: "terminal" },
    }),
    isInstalled: async () => true,
    launch: vi.fn(async () => {}),
  };
}

describe("editor target IPC handlers", () => {
  test("lists installed targets and forwards valid launch and default app requests", async () => {
    const runtime = createFakeRuntime();
    const target = createFakeTarget();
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
    expect(target.launch).toHaveBeenCalledWith(
      {
        editorId: "vscode",
        workspacePath: "/repo",
        filePath: "/repo/src/index.ts",
        line: 10,
        column: 2,
      },
      runtime,
    );

    await handlers.openDefaultApp({ path: " /repo/README.md " });
    expect(runtime.openPath).toHaveBeenCalledWith("/repo/README.md");
  });

  test("rejects malformed payloads before invoking runtime operations", async () => {
    const runtime = createFakeRuntime();
    const target = createFakeTarget();
    const handlers = createEditorTargetHandlers({ runtime, targets: [target] });

    await expect(handlers.listTargets({ workspacePath: "   " })).rejects.toThrow();
    await expect(handlers.openTarget({ editorId: "", workspacePath: "/repo" })).rejects.toThrow();
    await expect(
      handlers.openTarget({ editorId: "vscode", workspacePath: "/repo", line: 0 }),
    ).rejects.toThrow();
    await expect(handlers.openDefaultApp({ path: "" })).rejects.toThrow();
    expect(target.launch).not.toHaveBeenCalled();
    expect(runtime.openPath).not.toHaveBeenCalled();
  });
});
