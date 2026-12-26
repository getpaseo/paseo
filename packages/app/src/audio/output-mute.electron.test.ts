import { describe, expect, it } from "vitest";
import { createElectronOutputMute, isElectronOutputMuteSupported } from "./output-mute.electron";

describe("isElectronOutputMuteSupported", () => {
  it("supports macOS and Linux only", () => {
    expect(isElectronOutputMuteSupported("darwin")).toBe(true);
    expect(isElectronOutputMuteSupported("linux")).toBe(true);
    expect(isElectronOutputMuteSupported("win32")).toBe(false);
    expect(isElectronOutputMuteSupported(undefined)).toBe(false);
  });
});

describe("createElectronOutputMute", () => {
  it("invokes mute_output and restore_output on supported platforms", async () => {
    const calls: Array<{ command: string; args?: { claimId: string } }> = [];
    const outputMute = createElectronOutputMute({
      getPlatform: () => "darwin",
      invoke: async (command, args) => {
        calls.push({ command, args });
      },
    });

    expect(outputMute.isSupported).toBe(true);
    await outputMute.mute("pane-a");
    await outputMute.restore("pane-a");
    expect(calls).toEqual([
      { command: "mute_output", args: { claimId: "pane-a" } },
      { command: "restore_output", args: { claimId: "pane-a" } },
    ]);
  });

  it("no-ops on Windows Electron", async () => {
    const calls: string[] = [];
    const outputMute = createElectronOutputMute({
      getPlatform: () => "win32",
      invoke: async (command) => {
        calls.push(command);
      },
    });

    expect(outputMute.isSupported).toBe(false);
    await outputMute.mute();
    await outputMute.restore();
    expect(calls).toEqual([]);
  });

  it("swallows invoke failures so dictation never crashes on IPC errors", async () => {
    const outputMute = createElectronOutputMute({
      getPlatform: () => "linux",
      invoke: async () => {
        throw new Error("IPC channel closed");
      },
    });

    await expect(outputMute.mute()).resolves.toBeUndefined();
    await expect(outputMute.restore()).resolves.toBeUndefined();
  });
});
