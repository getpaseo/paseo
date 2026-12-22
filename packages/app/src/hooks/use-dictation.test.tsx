/**
 * @vitest-environment jsdom
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DictationAudioSource,
  DictationAudioSourceConfig,
} from "./use-dictation-audio-source.types";
import { useDictation } from "./use-dictation";

interface KeepAwakeHarness {
  activeTags: Set<string>;
  activateCalls: string[];
  deactivateCalls: string[];
  nextActivate: () => Promise<void>;
}

const keepAwakeHarness: KeepAwakeHarness = {
  activeTags: new Set(),
  activateCalls: [],
  deactivateCalls: [],
  nextActivate: () => Promise.resolve(),
};

vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: async (tag: string) => {
    keepAwakeHarness.activateCalls.push(tag);
    await keepAwakeHarness.nextActivate();
    keepAwakeHarness.activeTags.add(tag);
  },
  deactivateKeepAwake: async (tag: string) => {
    keepAwakeHarness.deactivateCalls.push(tag);
    if (!keepAwakeHarness.activeTags.has(tag)) {
      throw new Error(`The wake lock with tag ${tag} has not activated yet`);
    }
    keepAwakeHarness.activeTags.delete(tag);
  },
}));

interface AudioSourceHarness {
  startImpl: () => Promise<void>;
  stopImpl: () => Promise<void>;
  config: DictationAudioSourceConfig | null;
}

const audioHarness: AudioSourceHarness = {
  startImpl: () => Promise.resolve(),
  stopImpl: () => Promise.resolve(),
  config: null,
};

vi.mock("@/hooks/use-dictation-audio-source", () => ({
  useDictationAudioSource: (config: DictationAudioSourceConfig): DictationAudioSource => {
    audioHarness.config = config;
    return {
      start: () => audioHarness.startImpl(),
      stop: () => audioHarness.stopImpl(),
      volume: 0,
      isPaused: false,
    };
  },
}));

function createDeferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useDictation keep-awake", () => {
  beforeEach(() => {
    keepAwakeHarness.activeTags.clear();
    keepAwakeHarness.activateCalls = [];
    keepAwakeHarness.deactivateCalls = [];
    keepAwakeHarness.nextActivate = () => Promise.resolve();
    audioHarness.startImpl = () => Promise.resolve();
    audioHarness.stopImpl = () => Promise.resolve();
    audioHarness.config = null;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps the screen awake while recording and releases the lock on confirm", async () => {
    const { result } = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
      }),
    );

    expect(keepAwakeHarness.activateCalls).toHaveLength(0);
    expect(keepAwakeHarness.deactivateCalls).toHaveLength(0);

    await act(async () => {
      await result.current.startDictation();
    });

    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(1);
    });
    const [tag] = [...keepAwakeHarness.activeTags];
    expect(tag).toMatch(/^paseo:dictation:/);

    await act(async () => {
      await result.current.confirmDictation();
    });

    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(0);
    });
    expect(keepAwakeHarness.deactivateCalls).toEqual([tag]);
  });

  it("releases the wake lock when dictation is cancelled", async () => {
    const { result } = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.startDictation();
    });
    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(1);
    });

    await act(async () => {
      await result.current.cancelDictation();
    });

    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(0);
    });
  });

  it("releases the wake lock when another audio source interrupts dictation", async () => {
    const onError = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const { result } = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
        onError,
      }),
    );

    await act(async () => {
      await result.current.startDictation();
    });
    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(1);
    });

    act(() => {
      audioHarness.config?.onInterruption?.();
    });

    await waitFor(() => {
      expect(result.current.isRecording).toBe(false);
      expect(keepAwakeHarness.activeTags.size).toBe(0);
    });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("releases the wake lock if the hook unmounts while recording", async () => {
    const { result, unmount } = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.startDictation();
    });
    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(1);
    });

    unmount();

    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(0);
    });
  });

  it("does not leak or clobber a newer wake lock when activation resolves after stopping", async () => {
    const firstActivation = createDeferred();
    const secondActivation = createDeferred();
    let callIndex = 0;
    keepAwakeHarness.nextActivate = () => {
      callIndex += 1;
      return callIndex === 1 ? firstActivation.promise : secondActivation.promise;
    };

    const { result } = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.startDictation();
    });
    expect(keepAwakeHarness.activateCalls).toHaveLength(1);

    // Stop before the first activation promise settles.
    await act(async () => {
      await result.current.cancelDictation();
    });
    expect(keepAwakeHarness.deactivateCalls).toHaveLength(0);

    // Start a second recording and let it acquire its own wake lock first.
    await act(async () => {
      await result.current.startDictation();
    });
    await act(async () => {
      secondActivation.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(1);
    });
    const secondTag = keepAwakeHarness.activateCalls[1];
    expect(keepAwakeHarness.activeTags.has(secondTag)).toBe(true);

    // Late resolution of the first activation must clean up only its own tag.
    await act(async () => {
      firstActivation.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(keepAwakeHarness.deactivateCalls).toEqual([keepAwakeHarness.activateCalls[0]]);
    });
    expect(keepAwakeHarness.activeTags.has(secondTag)).toBe(true);
    expect(keepAwakeHarness.activeTags.size).toBe(1);
  });

  it("keeps recording if keep-awake is unavailable on the current platform", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    keepAwakeHarness.nextActivate = () =>
      Promise.reject(new Error("Power inhibition is not available in the GPUI build."));

    const { result } = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.startDictation();
    });

    await waitFor(() => {
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
    expect(result.current.isRecording).toBe(true);
    expect(result.current.error).toBeNull();

    await act(async () => {
      await result.current.cancelDictation();
    });
    expect(keepAwakeHarness.deactivateCalls).toHaveLength(0);
  });

  it("does not acquire keep-awake when microphone capture fails to start", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    audioHarness.startImpl = () => Promise.reject(new Error("Microphone permission denied"));

    const { result } = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.startDictation();
    });

    expect(result.current.isRecording).toBe(false);
    expect(keepAwakeHarness.activateCalls).toHaveLength(0);
    expect(keepAwakeHarness.activeTags.size).toBe(0);
  });

  it("releases the wake lock on reset and isolates retained idle composers", async () => {
    const recordingHook = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
      }),
    );
    const idleHook = renderHook(() =>
      useDictation({
        client: null,
        onTranscript: vi.fn(),
      }),
    );

    await act(async () => {
      await recordingHook.result.current.startDictation();
    });
    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(1);
    });

    // Unmounting an idle retained composer must not disturb the recording tab's wake lock.
    idleHook.unmount();
    expect(keepAwakeHarness.activeTags.size).toBe(1);
    expect(keepAwakeHarness.deactivateCalls).toHaveLength(0);

    act(() => {
      recordingHook.result.current.reset();
    });
    await waitFor(() => {
      expect(keepAwakeHarness.activeTags.size).toBe(0);
    });
  });
});
