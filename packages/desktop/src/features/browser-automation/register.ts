import { ipcMain } from "electron";

export function registerBrowserAutomationIpc(): void {
  ipcMain.handle(
    "paseo:browser:execute-automation-command",
    async (event, rawRequest: unknown, rawContext: unknown) => {
      const { handleBrowserAutomationCommand } = await import("./ipc.js");
      return handleBrowserAutomationCommand(event, rawRequest, rawContext);
    },
  );
}
