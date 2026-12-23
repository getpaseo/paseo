import { ipcMain } from "electron";

const nativeBrowserChannels = [
  "paseo:browser:native-frame",
  "paseo:browser:native-command",
  "paseo:browser:native-events",
] as const;
export type NativeBrowserIpcChannel = (typeof nativeBrowserChannels)[number];

export interface IpcHandlerRegistry {
  handle(channel: string, listener: (...args: unknown[]) => unknown): void;
}

export function registerBrowserAutomationIpc(options?: { ipc?: IpcHandlerRegistry }): void {
  const ipc = options?.ipc ?? ipcMain;
  for (const channel of nativeBrowserChannels) {
    ipc.handle(channel, async (...args) => {
      const { handleNativeBrowserIpc } = await import("./ipc.js");
      return handleNativeBrowserIpc(channel, ...args);
    });
  }
  ipc.handle(
    "paseo:browser:execute-automation-command",
    async (event, rawRequest: unknown, rawContext: unknown) => {
      const { handleBrowserAutomationCommand } = await import("./ipc.js");
      return handleBrowserAutomationCommand({ event, rawRequest, rawContext });
    },
  );
}
