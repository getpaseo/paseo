import { describe, expect, it } from "vitest";
import { createElectronOutputMute, isElectronOutputMuteSupported } from "./output-mute.electron";

describe("isElectronOutputMuteSupported", () => {
  it("supports macOS, Linux, and Windows", () => {
    expect(isElectronOutputMuteSupported("darwin")).toBe(true);
    expect(isElectronOutputMuteSupported("linux")).toBe(true);
    expect(isElectronOutputMuteSupported("win32")).toBe(true);
    expect(isElectronOutputMuteSupported("freebsd")).toBe(false);
    expect(isElectronOutputMuteSupported(undefined)).toBe(false);
  });
});

describe("createElectronOutputMute", () => {
  it("ref-counts overlapping panes and sends arg-less IPC only on 0->1 and 1->0", async () => {
    const calls: string[] = [];
    const outputMute = createElectronOutputMute({
      getPlatform: () => "darwin",
      invoke: async (command) => {
        calls.push(command);
      },
    });

    expect(outputMute.isSupported).toBe(true);
    await outputMute.restore();
    expect(calls).toEqual([]);

    await outputMute.mute();
    await outputMute.mute();
    expect(calls).toEqual(["mute_output"]);

    await outputMute.restore();
    expect(calls).toEqual(["mute_output"]);

    await outputMute.restore();
    await outputMute.restore();
    expect(calls).toEqual(["mute_output", "restore_output"]);
  });

  it("supports Windows Electron and sends mute_output and restore_output IPC", async () => {
    const calls: string[] = [];
    const outputMute = createElectronOutputMute({
      getPlatform: () => "win32",
      invoke: async (command) => {
        calls.push(command);
      },
    });

    expect(outputMute.isSupported).toBe(true);
    await outputMute.mute();
    await outputMute.restore();
    expect(calls).toEqual(["mute_output", "restore_output"]);
  });

  it("no-ops on unsupported Electron platforms", async () => {
    const calls: string[] = [];
    const outputMute = createElectronOutputMute({
      getPlatform: () => "freebsd",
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
