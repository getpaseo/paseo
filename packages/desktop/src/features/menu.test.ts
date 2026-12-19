import { describe, expect, it } from "vitest";
import {
  buildApplicationMenuTemplate,
  reloadActiveBrowserOrWindow,
  runEditCommand,
} from "./menu.js";

it.runIf(process.platform !== "darwin")("keeps the Window > Close action without Ctrl+W", () => {
  const template = buildApplicationMenuTemplate({ onNewWindow: () => {} }, false);
  const windowMenu = template.find((item) => item.label === "Window");
  const closeItem = windowMenu?.submenu?.find((item) => item.role === "close");

  expect(closeItem).toMatchObject({ role: "close", accelerator: "", registerAccelerator: false });
});

class FakeWebContents {
  public readonly reloads: string[] = [];

  public constructor(public readonly id: number) {}

  public isLoadingMainFrame(): boolean {
    return false;
  }

  public stop(): void {
    this.reloads.push("stop");
  }

  public reload(): void {
    this.reloads.push("reload");
  }

  public reloadIgnoringCache(): void {
    this.reloads.push("force-reload");
  }
}

class BrowserReloads {
  public readonly firstWindow = { webContents: new FakeWebContents(101) };
  public readonly secondWindow = { webContents: new FakeWebContents(202) };
  public readonly firstBrowser = new FakeWebContents(11);
  public readonly secondBrowser = new FakeWebContents(22);
  public readonly resolvedHostWindowIds: number[] = [];

  public activeBrowserForHostWindow(hostWebContentsId: number): FakeWebContents | null {
    this.resolvedHostWindowIds.push(hostWebContentsId);
    return hostWebContentsId === 101 ? this.firstBrowser : this.secondBrowser;
  }
}

describe("reloadActiveBrowserOrWindow", () => {
  it("reloads only the active browser belonging to the supplied window", () => {
    const browserReloads = new BrowserReloads();

    reloadActiveBrowserOrWindow({
      win: browserReloads.firstWindow,
      getActiveBrowserContentsForHostWindow:
        browserReloads.activeBrowserForHostWindow.bind(browserReloads),
    });

    expect(browserReloads.resolvedHostWindowIds).toEqual([101]);
    expect(browserReloads.firstBrowser.reloads).toEqual(["reload"]);
    expect(browserReloads.secondBrowser.reloads).toEqual([]);
    expect(browserReloads.firstWindow.webContents.reloads).toEqual([]);
  });

  it("force reloads only the active browser belonging to the supplied window", () => {
    const browserReloads = new BrowserReloads();

    reloadActiveBrowserOrWindow({
      win: browserReloads.secondWindow,
      getActiveBrowserContentsForHostWindow:
        browserReloads.activeBrowserForHostWindow.bind(browserReloads),
      ignoreCache: true,
    });

    expect(browserReloads.resolvedHostWindowIds).toEqual([202]);
    expect(browserReloads.firstBrowser.reloads).toEqual([]);
    expect(browserReloads.secondBrowser.reloads).toEqual(["force-reload"]);
    expect(browserReloads.secondWindow.webContents.reloads).toEqual([]);
  });
});

describe("runEditCommand", () => {
  class FakeContents {
    public readonly sent: Array<{ channel: string; payload: unknown }> = [];
    public readonly edits: string[] = [];

    public constructor(
      public readonly id: number,
      private readonly focusIsRichEditor = false,
    ) {}

    public send(channel: string, payload: unknown): void {
      this.sent.push({ channel, payload });
    }

    public executeJavaScript(): Promise<unknown> {
      return Promise.resolve(this.focusIsRichEditor);
    }

    public undo(): void {
      this.edits.push("undo");
    }

    public redo(): void {
      this.edits.push("redo");
    }
  }

  it("asks the app to undo and redo in a rich editor that has focus", async () => {
    const host = new FakeContents(101, true);

    await runEditCommand({ hostContents: host, focusedContents: host, command: "undo" });
    await runEditCommand({ hostContents: host, focusedContents: null, command: "redo" });

    expect(host.sent).toEqual([
      { channel: "paseo:event:edit-command", payload: { command: "undo" } },
      { channel: "paseo:event:edit-command", payload: { command: "redo" } },
    ]);
    expect(host.edits).toEqual([]);
  });

  it("keeps Chromium's own undo for a text field or frame that has focus", async () => {
    const host = new FakeContents(101, false);

    await runEditCommand({ hostContents: host, focusedContents: host, command: "undo" });

    expect(host.edits).toEqual(["undo"]);
    expect(host.sent).toEqual([]);
  });

  it("undoes inside a browser page that has focus instead of the app's editor", async () => {
    const host = new FakeContents(101, true);
    const page = new FakeContents(11);

    await runEditCommand({ hostContents: host, focusedContents: page, command: "redo" });

    expect(page.edits).toEqual(["redo"]);
    expect(host.sent).toEqual([]);
  });

  it("offers Undo and Redo as menu items the app handles", () => {
    const template = buildApplicationMenuTemplate({ onNewWindow: () => {} }, false);
    const editMenu = template.find((item) => item.label === "Edit");
    const items = Array.isArray(editMenu?.submenu) ? editMenu.submenu : [];

    expect(items.slice(0, 2).map((item) => item.label)).toEqual(["Undo", "Redo"]);
  });
});
