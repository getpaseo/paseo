import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";

vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] }, powerMonitor: {} }));

import { registerSystemResumeForwarding, SYSTEM_RESUMED_EVENT } from "./system-resume";

function fakeWindow(destroyed = false) {
  const sent: string[] = [];
  return {
    sent,
    isDestroyed: () => destroyed,
    webContents: { send: (channel: string) => sent.push(channel) },
  };
}

describe("registerSystemResumeForwarding", () => {
  test("tells every live window when the machine resumes or unlocks", () => {
    const power = new EventEmitter();
    const open = fakeWindow();
    const closed = fakeWindow(true);
    registerSystemResumeForwarding(power, () => [open, closed]);

    power.emit("resume");
    power.emit("unlock-screen");

    expect(open.sent).toEqual([SYSTEM_RESUMED_EVENT, SYSTEM_RESUMED_EVENT]);
    expect(closed.sent).toEqual([]);
  });

  test("stops forwarding once unregistered", () => {
    const power = new EventEmitter();
    const win = fakeWindow();
    const unregister = registerSystemResumeForwarding(power, () => [win]);
    unregister();
    power.emit("resume");
    expect(win.sent).toEqual([]);
  });
});
