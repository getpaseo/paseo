import { describe, expect, it } from "vitest";
import { createPlayAudio, type AudioPlaybackSource } from "@/audio";
import { createPluginAudioOutput } from "./audio-output";

const SAMPLE_WAV_BASE64 = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";

function fakeEngine(label: string, played: string[]) {
  return {
    async play(source: AudioPlaybackSource): Promise<number> {
      const bytes = await source.arrayBuffer();
      played.push(`${label}:${source.type}:${bytes.byteLength}`);
      return 1;
    },
  };
}

describe("createPluginAudioOutput", () => {
  it("forwards playAudio captured before an engine swap to the newly attached engine", async () => {
    const output = createPluginAudioOutput();
    const controller = new AbortController();
    const playAudio = createPlayAudio(output, controller.signal);
    const played: string[] = [];

    const first = fakeEngine("first", played);
    const second = fakeEngine("second", played);

    const detachFirst = output.attach(first);
    await playAudio({ base64: SAMPLE_WAV_BASE64, mimeType: "audio/wav" });

    detachFirst();
    await expect(playAudio({ base64: SAMPLE_WAV_BASE64, mimeType: "audio/wav" })).rejects.toThrow(
      "Audio output is unavailable",
    );

    const detachSecond = output.attach(second);
    await playAudio({ base64: SAMPLE_WAV_BASE64, mimeType: "audio/wav" });

    // Stale detach from an earlier mount must not clear a newer engine.
    detachFirst();
    await playAudio({ base64: SAMPLE_WAV_BASE64, mimeType: "audio/wav" });

    detachSecond();
    await expect(playAudio({ base64: SAMPLE_WAV_BASE64, mimeType: "audio/wav" })).rejects.toThrow(
      "Audio output is unavailable",
    );

    expect(played).toEqual(["first:audio/wav:44", "second:audio/wav:44", "second:audio/wav:44"]);
  });

  it("rejects cleanly when no engine is attached", async () => {
    const output = createPluginAudioOutput();
    const playAudio = createPlayAudio(output, new AbortController().signal);

    await expect(playAudio({ base64: SAMPLE_WAV_BASE64, mimeType: "audio/wav" })).rejects.toThrow(
      "Audio output is unavailable",
    );
  });
});
