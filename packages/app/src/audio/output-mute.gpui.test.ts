import { describe, expect, it } from "vitest";
import { createGpuiOutputMute, type GpuiSystemOutputMuteModule } from "./output-mute.gpui";

describe("createGpuiOutputMute", () => {
  it("reports isSupported without eagerly loading the native module and delegates mute/restore", async () => {
    const calls: string[] = [];
    let loadCount = 0;
    const systemModule: GpuiSystemOutputMuteModule = {
      async muteOutput() {
        calls.push("muteOutput");
      },
      async restoreOutput() {
        calls.push("restoreOutput");
      },
    };

    const outputMute = createGpuiOutputMute(() => {
      loadCount += 1;
      return systemModule;
    });

    expect(outputMute.isSupported).toBe(true);
    expect(loadCount).toBe(0);

    await outputMute.mute();
    await outputMute.restore();
    await outputMute.mute();
    await outputMute.restore();

    expect(loadCount).toBe(1);
    expect(calls).toEqual(["muteOutput", "restoreOutput", "muteOutput", "restoreOutput"]);
  });

  it("swallows native rejections and loader errors so dictation never crashes", async () => {
    const failingCalls = createGpuiOutputMute(() => ({
      async muteOutput() {
        throw new Error("CoreAudio unavailable");
      },
      async restoreOutput() {
        throw new Error("CoreAudio unavailable");
      },
    }));

    await expect(failingCalls.mute()).resolves.toBeUndefined();
    await expect(failingCalls.restore()).resolves.toBeUndefined();

    const failingLoader = createGpuiOutputMute(() => {
      throw new Error("@react-native-gpui/system not linked");
    });

    expect(failingLoader.isSupported).toBe(true);
    await expect(failingLoader.mute()).resolves.toBeUndefined();
    await expect(failingLoader.restore()).resolves.toBeUndefined();
  });
});
