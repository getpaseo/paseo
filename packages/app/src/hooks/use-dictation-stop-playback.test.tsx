/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setSharedPlaybackEngine } from "@/audio";
import { useDictation } from "@/hooks/use-dictation";
import { i18n } from "@/i18n/i18next";

const audioStart = vi.fn(async () => {});
const audioStop = vi.fn(async () => {});

// Keep the hook's dependency graph off the daemon protocol; this test only exercises the
// order between the playback stop and capture start.
vi.mock("@/types/stream", () => ({ generateMessageId: () => "dictation-test-id" }));
vi.mock("@/dictation/result", () => ({
  completeDictation: async () => ({ kind: "empty", reason: "no-audio" }),
}));

vi.mock("@/hooks/use-dictation-audio-source", () => ({
  useDictationAudioSource: () => ({
    start: audioStart,
    stop: audioStop,
    volume: 0,
    isPaused: false,
  }),
}));

function wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

describe("useDictation playback stop", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("stops shared playback before dictation capture starts", async () => {
    const engine = { stop: vi.fn(), clearQueue: vi.fn() };
    const detach = setSharedPlaybackEngine(engine);
    try {
      const { result } = renderHook(
        () => useDictation({ targetKey: "test", client: null, onTranscript: vi.fn() }),
        { wrapper },
      );

      await act(async () => {
        await result.current.startDictation();
      });

      expect(engine.stop).toHaveBeenCalledTimes(1);
      expect(engine.clearQueue).toHaveBeenCalledTimes(1);
      expect(audioStart).toHaveBeenCalledTimes(1);
      expect(vi.mocked(engine.stop).mock.invocationCallOrder[0]).toBeLessThan(
        audioStart.mock.invocationCallOrder[0],
      );
      expect(vi.mocked(engine.clearQueue).mock.invocationCallOrder[0]).toBeLessThan(
        audioStart.mock.invocationCallOrder[0],
      );
    } finally {
      detach();
    }
  });
});
