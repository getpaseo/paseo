import { spawn } from "node:child_process";
import { platform } from "node:os";
export interface BrowserOpener {
  open(url: string): Promise<void>;
}

type BrowserLaunch = (command: string, args: string[]) => Promise<void>;

interface SystemBrowserOptions {
  hostPlatform?: NodeJS.Platform;
  launch?: BrowserLaunch;
}

export class SystemBrowser implements BrowserOpener {
  private readonly hostPlatform: NodeJS.Platform;
  private readonly launch: BrowserLaunch;

  constructor(options: SystemBrowserOptions = {}) {
    this.hostPlatform = options.hostPlatform ?? platform();
    this.launch = options.launch ?? launchDetached;
  }

  async open(url: string): Promise<void> {
    if (this.hostPlatform === "win32") {
      await this.launch("rundll32.exe", ["url.dll,FileProtocolHandler", url]);
      return;
    }
    await this.launch(this.hostPlatform === "darwin" ? "open" : "xdg-open", [url]);
  }
}

async function launchDetached(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, shell: false, stdio: "ignore" });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", reject);
  });
}
