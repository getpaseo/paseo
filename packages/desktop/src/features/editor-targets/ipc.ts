import { ipcMain } from "electron";

import type { EditorTargetHandlers } from "./handlers.js";
import type { EditorTarget, EditorTargetRuntime } from "./target.js";

interface IpcHandlerRegistry {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

export function registerEditorTargetHandlers(
  options: {
    ipc?: IpcHandlerRegistry;
    runtime?: EditorTargetRuntime;
    targets?: readonly EditorTarget[];
  } = {},
): void {
  const ipc = options.ipc ?? ipcMain;
  let handlersPromise: Promise<EditorTargetHandlers> | undefined;

  function loadHandlers(): Promise<EditorTargetHandlers> {
    if (!handlersPromise) {
      handlersPromise = import("./handlers.js").then(({ createEditorTargetHandlers }) =>
        createEditorTargetHandlers({ runtime: options.runtime, targets: options.targets }),
      );
    }
    return handlersPromise;
  }

  ipc.handle("paseo:editor:listTargets", async (_event, payload: unknown) => {
    return (await loadHandlers()).listTargets(payload);
  });
  ipc.handle("paseo:editor:openTarget", async (_event, payload: unknown) => {
    await (await loadHandlers()).openTarget(payload);
  });
  ipc.handle("paseo:editor:openDefaultApp", async (_event, payload: unknown) => {
    await (await loadHandlers()).openDefaultApp(payload);
  });
}
