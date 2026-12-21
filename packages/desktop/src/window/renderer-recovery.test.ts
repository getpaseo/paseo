import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { reloadWhenRendererExits } from "./renderer-recovery.js";

class Contents extends EventEmitter {
  reloads = 0;
  url = "paseo://app/";
  getURL() {
    return this.url;
  }
  reload() {
    this.reloads += 1;
  }
  exit(reason: string) {
    this.emit("render-process-gone", {}, { reason, exitCode: reason === "clean-exit" ? 0 : 15 });
  }
  failLoad(errorCode: number, errorDescription: string) {
    this.emit("did-fail-load", {}, errorCode, errorDescription, this.url, true);
  }
  finishLoad() {
    this.emit("did-finish-load");
  }
}

class Window {
  webContents = new Contents();
  destroyed = false;
  isDestroyed() {
    return this.destroyed;
  }
}

function recoverableWindow(options: { rendererExitGraceMs?: number } = {}) {
  const win = new Window();
  let time = 0;
  const recovery = reloadWhenRendererExits(win, {
    now: () => time,
    rendererExitGraceMs: options.rendererExitGraceMs,
  });
  return {
    win,
    recovery,
    advance(ms: number) {
      time += ms;
    },
  };
}

function pendingLoad() {
  let rejectLoad: (error: Error) => void = () => {};
  const promise = new Promise<void>((_resolve, reject) => {
    rejectLoad = reject;
  });
  return {
    promise,
    reject(error: Error) {
      rejectLoad(error);
    },
  };
}

describe("reloadWhenRendererExits", () => {
  it("reloads the window when its renderer is killed", () => {
    const { win } = recoverableWindow();
    win.webContents.exit("killed");
    expect(win.webContents.reloads).toBe(1);
  });

  it("reloads after a renderer crash or out-of-memory exit", () => {
    const { win, advance } = recoverableWindow();
    win.webContents.exit("crashed");
    advance(120_000);
    win.webContents.exit("oom");
    expect(win.webContents.reloads).toBe(2);
  });

  it("leaves a renderer that exited cleanly alone", () => {
    const { win } = recoverableWindow();
    win.webContents.exit("clean-exit");
    expect(win.webContents.reloads).toBe(0);
  });

  it("leaves a renderer that exits before the first page commits to Chromium", () => {
    const { win } = recoverableWindow();
    win.webContents.url = "";
    win.webContents.exit("killed");
    expect(win.webContents.reloads).toBe(0);
  });

  it("leaves a closed window closed", () => {
    const { win } = recoverableWindow();
    win.destroyed = true;
    win.webContents.exit("killed");
    expect(win.webContents.reloads).toBe(0);
  });

  it("stops reloading a renderer that keeps exiting, and recovers again later", () => {
    const { win, advance } = recoverableWindow();
    for (let exit = 0; exit < 5; exit += 1) {
      win.webContents.exit("crashed");
      advance(1_000);
    }
    expect(win.webContents.reloads).toBe(3);

    advance(60_000);
    win.webContents.exit("killed");
    expect(win.webContents.reloads).toBe(4);
  });

  it("waits for the recovery reload when the renderer is killed during the first page load", async () => {
    const { win, recovery } = recoverableWindow();
    const load = pendingLoad();
    const startup = recovery.loadInitialPage(() => load.promise);
    load.reject(new Error("ERR_FAILED (-2) loading 'paseo://app/'"));
    await Promise.resolve();
    win.webContents.exit("killed");
    expect(win.webContents.reloads).toBe(1);
    win.webContents.finishLoad();
    await expect(startup).resolves.toBeUndefined();
  });

  it("still fails startup when the first page cannot load", async () => {
    const { win, recovery } = recoverableWindow();
    const load = pendingLoad();
    const startup = recovery.loadInitialPage(() => load.promise);
    win.webContents.failLoad(-102, "ERR_CONNECTION_REFUSED");
    load.reject(new Error("ERR_CONNECTION_REFUSED (-102)"));
    await expect(startup).rejects.toThrow(
      "Failed to load the window page: ERR_CONNECTION_REFUSED (-102)",
    );
    expect(win.webContents.reloads).toBe(0);
  });

  it("fails startup when the recovery reload cannot load the page", async () => {
    const { win, recovery } = recoverableWindow();
    const load = pendingLoad();
    const startup = recovery.loadInitialPage(() => load.promise);
    load.reject(new Error("ERR_FAILED (-2)"));
    await Promise.resolve();
    win.webContents.exit("killed");
    expect(win.webContents.reloads).toBe(1);
    win.webContents.failLoad(-102, "ERR_CONNECTION_REFUSED");
    await expect(startup).rejects.toThrow(
      "Failed to load the window page: ERR_CONNECTION_REFUSED (-102)",
    );
  });

  it("fails startup when the renderer keeps exiting during the first page load", async () => {
    const { win, recovery } = recoverableWindow();
    const load = pendingLoad();
    const startup = recovery.loadInitialPage(() => load.promise);
    load.reject(new Error("ERR_FAILED (-2)"));
    await Promise.resolve();
    for (let exit = 0; exit < 4; exit += 1) {
      win.webContents.exit("crashed");
    }
    await expect(startup).rejects.toThrow("Renderer exited repeatedly while loading the page");
    expect(win.webContents.reloads).toBe(3);
  });

  it("fails startup when the first load fails without a renderer exit", async () => {
    const { win, recovery } = recoverableWindow({ rendererExitGraceMs: 5 });
    const load = pendingLoad();
    const startup = recovery.loadInitialPage(() => load.promise);
    load.reject(new Error("ERR_ABORTED (-3)"));
    await expect(startup).rejects.toThrow("ERR_ABORTED (-3)");
    expect(win.webContents.reloads).toBe(0);
  });
});
