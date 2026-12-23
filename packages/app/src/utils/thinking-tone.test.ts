import { describe, expect, it } from "vitest";
import { buildPcm16Wav } from "@/test-utils/pcm16-wav";
import { parsePcm16Wav } from "@/utils/pcm16-wav";

describe("parsePcm16Wav", () => {
  it("parses mono PCM16 wav data", () => {
    const buffer = buildPcm16Wav({
      sampleRate: 16000,
      samples: [100, -200, 300],
    });

    const parsed = parsePcm16Wav(buffer);

    expect(parsed).not.toBeNull();
    expect(parsed?.sampleRate).toBe(16000);
    expect(Array.from(parsed?.samples ?? [])).toEqual([100, -200, 300]);
  });

  it("downmixes multichannel PCM16 wav data to mono", () => {
    const buffer = buildPcm16Wav({
      channels: 2,
      samples: [1000, -1000, 3000, 1000],
    });

    const parsed = parsePcm16Wav(buffer);

    expect(parsed).not.toBeNull();
    expect(Array.from(parsed?.samples ?? [])).toEqual([0, 2000]);
  });

  it("rejects non-wav payloads", () => {
    const buffer = new TextEncoder().encode("not-a-wav").buffer;

    expect(parsePcm16Wav(buffer)).toBeNull();
  });
});
