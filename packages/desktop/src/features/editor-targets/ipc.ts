import { ipcMain } from "electron";

import type { EditorTarget, EditorTargetLaunchInput, EditorTargetRuntime } from "./target.js";

interface IpcHandlerRegistry {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalTrimmedString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid editor target ${field}`);
  }
  return value.trim();
}

function readRequiredTrimmedString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid editor target ${field}`);
  }
  return value.trim();
}

function readOptionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid editor target ${field}`);
  }
  return value;
}

function parseListInput(payload: unknown): { workspacePath?: string } {
  const input = payload ?? {};
  if (!isRecord(input)) throw new Error("Invalid editor target list payload");
  return { workspacePath: readOptionalTrimmedString(input.workspacePath, "workspacePath") };
}

function parseLaunchInput(payload: unknown): EditorTargetLaunchInput & { editorId: string } {
  if (!isRecord(payload)) throw new Error("Invalid editor target launch payload");
  return {
    editorId: readRequiredTrimmedString(payload.editorId, "editorId"),
    workspacePath: readRequiredTrimmedString(payload.workspacePath, "workspacePath"),
    filePath: readOptionalTrimmedString(payload.filePath, "filePath"),
    line: readOptionalPositiveInt(payload.line, "line"),
    column: readOptionalPositiveInt(payload.column, "column"),
  };
}

function parseDefaultAppInput(payload: unknown): { path: string } {
  if (!isRecord(payload)) throw new Error("Invalid default app payload");
  return { path: readRequiredTrimmedString(payload.path, "path") };
}

export function registerEditorTargetHandlers(
  options: {
    ipc?: IpcHandlerRegistry;
    runtime?: EditorTargetRuntime;
    targets?: readonly EditorTarget[];
  } = {},
): void {
  const ipc = options.ipc ?? ipcMain;
  let cachedRuntime: EditorTargetRuntime | undefined = options.runtime;
  let modulesPromise:
    | Promise<{
        registry: typeof import("./registry.js");
        runtime: EditorTargetRuntime;
      }>
    | undefined;

  function loadEditorTargets() {
    if (!modulesPromise) {
      modulesPromise = (async () => {
        const registry = await import("./registry.js");
        if (!cachedRuntime) {
          const { createEditorTargetRuntime } = await import("./runtime.js");
          cachedRuntime = createEditorTargetRuntime();
        }
        return { registry, runtime: cachedRuntime };
      })();
    }
    return modulesPromise;
  }

  ipc.handle("paseo:editor:listTargets", async (_event, payload: unknown) => {
    const { workspacePath } = parseListInput(payload);
    const { registry, runtime } = await loadEditorTargets();
    return registry.listAvailableEditorTargets(runtime, options.targets, { workspacePath });
  });
  ipc.handle("paseo:editor:openTarget", async (_event, payload: unknown) => {
    const input = parseLaunchInput(payload);
    const { registry, runtime } = await loadEditorTargets();
    await registry.openEditorTarget(input, runtime, options.targets);
  });
  ipc.handle("paseo:editor:openDefaultApp", async (_event, payload: unknown) => {
    const { path } = parseDefaultAppInput(payload);
    const { registry, runtime } = await loadEditorTargets();
    await registry.openInDefaultApp(path, runtime);
  });
}
