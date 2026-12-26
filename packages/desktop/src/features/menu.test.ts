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
    public readonly edits: string[] = [];

    public constructor(public readonly id: number) {}

    public undo(): void {
      this.edits.push("undo");
    }

    public redo(): void {
      this.edits.push("redo");
    }
  }

  it("leaves Undo and Redo to the app when an editor in it takes the command", async () => {
    const host = new FakeContents(101);
    const asked: string[] = [];
    const askApp = (command: string) => {
      asked.push(command);
      return Promise.resolve(true);
    };

    await runEditCommand({ hostContents: host, focusedContents: host, command: "undo", askApp });
    await runEditCommand({ hostContents: host, focusedContents: null, command: "redo", askApp });

    expect(asked).toEqual(["undo", "redo"]);
    expect(host.edits).toEqual([]);
  });

  it("keeps Chromium's own command for a text field or frame the app does not take", async () => {
    const host = new FakeContents(101);

    await runEditCommand({
      hostContents: host,
      focusedContents: host,
      command: "undo",
      askApp: () => Promise.resolve(false),
    });

    expect(host.edits).toEqual(["undo"]);
  });

  it("undoes inside a browser page that has focus without asking the app", async () => {
    const host = new FakeContents(101);
    const page = new FakeContents(11);
    const asked: string[] = [];

    await runEditCommand({
      hostContents: host,
      focusedContents: page,
      command: "redo",
      askApp: (command) => {
        asked.push(command);
        return Promise.resolve(true);
      },
    });

    expect(page.edits).toEqual(["redo"]);
    expect(asked).toEqual([]);
  });

  it("offers Undo and Redo as menu items the app handles", () => {
    const template = buildApplicationMenuTemplate({ onNewWindow: () => {} }, false);
    const editMenu = template.find((item) => item.label === "Edit");
    const items = Array.isArray(editMenu?.submenu) ? editMenu.submenu : [];

    expect(items.slice(0, 2).map((item) => item.label)).toEqual(["Undo", "Redo"]);
  });
});

describe("buildApplicationMenuTemplate zoom shortcuts", () => {
  function viewMenuItems(capturing: boolean) {
    const template = buildApplicationMenuTemplate({ onNewWindow: () => {} }, capturing);
    const viewMenu = template.find((item) => item.label === "View");
    return Array.isArray(viewMenu?.submenu) ? viewMenu.submenu : [];
  }

  function zoomItems(label: string, capturing = false) {
    return viewMenuItems(capturing).filter((item) => item.label === label);
  }

  function zoomShortcuts(label: string) {
    return zoomItems(label).map((item) => ({
      accelerator: item.accelerator,
      visible: item.visible !== false,
      enabled: item.enabled,
    }));
  }

  it("zooms in from a dedicated plus key and the numeric keypad", () => {
    expect(zoomShortcuts("Zoom In")).toEqual([
      { accelerator: "CmdOrCtrl+=", visible: true, enabled: true },
      { accelerator: "CmdOrCtrl+Plus", visible: false, enabled: true },
      { accelerator: "CmdOrCtrl+numadd", visible: false, enabled: true },
    ]);
  });

  it("zooms out and resets from the numeric keypad", () => {
    expect(zoomShortcuts("Zoom Out")).toEqual([
      { accelerator: "CmdOrCtrl+-", visible: true, enabled: true },
      { accelerator: "CmdOrCtrl+numsub", visible: false, enabled: true },
    ]);
    expect(zoomShortcuts("Actual Size")).toEqual([
      { accelerator: "CmdOrCtrl+0", visible: true, enabled: true },
      { accelerator: "CmdOrCtrl+num0", visible: false, enabled: true },
    ]);
  });

  it("keeps every zoom accelerator on the same click handler", () => {
    for (const label of ["Zoom In", "Zoom Out", "Actual Size"]) {
      const items = zoomItems(label);
      expect(items[0]?.click).toBeTypeOf("function");
      expect(new Set(items.map((item) => item.click)).size).toBe(1);
    }
  });

  it("disables all zoom accelerators while capturing a shortcut", () => {
    const items = ["Zoom In", "Zoom Out", "Actual Size"].flatMap((label) => zoomItems(label, true));

    expect(items.length).toBe(7);
    expect(items.every((item) => item.enabled === false)).toBe(true);
  });
});
