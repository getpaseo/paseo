import { ipcMain } from "electron";

export interface IpcHandlerRegistry {
  handle(channel: string, listener: (...args: unknown[]) => unknown): void;
}

export function registerBrowserAutomationIpc(options?: { ipc?: IpcHandlerRegistry }): void {
  const ipc = options?.ipc ?? ipcMain;
  ipc.handle(
    "paseo:browser:execute-automation-command",
    async (event, rawRequest: unknown, rawContext: unknown) => {
      const { handleBrowserAutomationCommand } = await import("./ipc.js");
      return handleBrowserAutomationCommand({ event, rawRequest, rawContext });
    },
  );
}
