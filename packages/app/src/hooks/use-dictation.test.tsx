/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import type { DictationAudioSourceConfig } from "./use-dictation-audio-source.types";
import { useDictation } from "./use-dictation";

afterEach(cleanup);

function createWakeLock(firstActivation?: Promise<void>) {
  const active = new Set<string>();
  const requested: string[] = [];
  const released: string[] = [];
  return {
    active,
    requested,
    released,
    activate: async (tag: string) => {
      requested.push(tag);
      if (requested.length === 1) {
        await firstActivation;
      }
      active.add(tag);
    },
    deactivate: async (tag: string) => {
      released.push(tag);
      active.delete(tag);
    },
  };
}

function mountComposer(wake = createWakeLock(), start = async () => {}) {
  let audio: DictationAudioSourceConfig;
  const errors: unknown[] = [];
  const dependencies = {
    wake,
    useAudioSource(config: DictationAudioSourceConfig) {
      audio = config;
      return { start, stop: async () => {}, volume: 0, isPaused: false };
    },
  };
  const hook = renderHook(() =>
    useDictation(
      {
        client: null,
        onTranscript: () => {},
        onError: (error) => {
          errors.push(error);
        },
      },
      dependencies,
    ),
  );
  return {
    ...hook,
    wake,
    errors,
    interrupt: () => act(() => audio.onInterruption?.()),
    start: () =>
      act(async () => {
        await hook.result.current.startDictation();
      }),
    cancel: () =>
      act(async () => {
        await hook.result.current.cancelDictation();
      }),
  };
}

async function startRecording() {
  const composer = mountComposer();
  expect(composer.wake.requested).toEqual([]);
  await composer.start();
  await waitFor(() => expect(composer.wake.active.size).toBe(1));
  return composer;
}

it.each(["confirm", "cancel", "reset", "unmount"] as const)(
  "releases the recording lock on %s",
  async (exit) => {
    const composer = await startRecording();
    const { wake, result } = composer;
    const [tag] = wake.active;
    switch (exit) {
      case "confirm":
        await act(async () => {
          await result.current.confirmDictation();
        });
        break;
      case "cancel":
        await composer.cancel();
        break;
      case "reset":
        act(() => result.current.reset());
        break;
      case "unmount":
        composer.unmount();
        break;
    }
    await waitFor(() => expect(wake.released).toEqual([tag]));
    expect(wake.active.size).toBe(0);
  },
);

it("routes interruptions to the recording composer after another composer mounts", async () => {
  const recording = await startRecording();
  const idle = mountComposer(recording.wake);
  recording.interrupt();
  expect(recording.result.current.isRecording).toBe(false);
  expect(recording.errors).toHaveLength(1);
  expect(idle.errors).toEqual([]);
  await waitFor(() => expect(recording.wake.active.size).toBe(0));
});

it("keeps recording when a retained idle composer unmounts", async () => {
  const recording = await startRecording();
  mountComposer(recording.wake).unmount();
  expect(recording.wake.active.size).toBe(1);
  expect(recording.wake.released).toEqual([]);
});

function delayFirstActivation() {
  const pending = createDeferred();
  const wake = createWakeLock(pending.promise);
  return { pending, ...mountComposer(wake) };
}

it("releases a late activation without disturbing a newer recording", async () => {
  const { pending, wake, start, cancel } = delayFirstActivation();
  await start();
  await cancel();
  expect(wake.released).toEqual([]);
  await start();
  const [first, second] = wake.requested;
  expect(first).not.toBe(second);
  expect([...wake.active]).toEqual([second]);
  pending.resolve();
  await waitFor(() => expect(wake.released).toEqual([first]));
  expect([...wake.active]).toEqual([second]);
});

it("continues recording when activation fails", async () => {
  const { pending, wake, start, cancel, result } = delayFirstActivation();
  await start();
  expect(wake.requested).toHaveLength(1);
  await act(async () => {
    pending.reject(new Error("unsupported"));
  });
  expect(result.current.isRecording).toBe(true);
  expect(result.current.error).toBeNull();
  expect(wake.active.size).toBe(0);
  await cancel();
  expect(wake.released).toEqual([]);
});

it("never requests a lock when microphone capture fails", async () => {
  const composer = mountComposer(createWakeLock(), async () => {
    throw new Error("denied");
  });
  await composer.start();
  expect(composer.result.current.isRecording).toBe(false);
  expect(composer.wake.requested).toEqual([]);
});
