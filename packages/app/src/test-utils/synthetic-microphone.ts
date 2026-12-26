import { onTestFinished } from "vitest";
import { createDeferred, type Deferred } from "@/test-utils/deferred";

export interface CloseHandle {
  started: Promise<void>;
  release: () => void;
  settled: Promise<void>;
}

interface HeldCloseEntry {
  gate: Deferred<void>;
  started: Deferred<void>;
  settled: Deferred<void>;
}

export interface SyntheticMicrophone {
  holdNextClose(): CloseHandle;
  deliverPcmFrame(): void;
  endLatestTrack(): void;
}

/**
 * Installs a synthetic Web Audio microphone onto `navigator.mediaDevices.getUserMedia`
 * and `AudioContext.prototype` for browser tests, restoring everything on test finish.
 */
export function installSyntheticMicrophone(): SyntheticMicrophone {
  const fixtureContext = new AudioContext();
  const { stream } = fixtureContext.createMediaStreamDestination();
  const originalGetUserMedia = Object.getOwnPropertyDescriptor(
    navigator.mediaDevices,
    "getUserMedia",
  );
  const originalCreateScriptProcessor = AudioContext.prototype.createScriptProcessor;
  const originalClose = AudioContext.prototype.close;
  const tracks: MediaStreamTrack[] = [];
  const closeQueue: HeldCloseEntry[] = [];
  const heldCloses: HeldCloseEntry[] = [];
  const unheldCloses: Array<Promise<void>> = [];
  let latestProcessor: ScriptProcessorNode | null = null;

  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => {
      const opening = stream.clone();
      tracks.push(...opening.getTracks());
      return opening;
    },
  });

  AudioContext.prototype.createScriptProcessor = function (...args) {
    const processor = originalCreateScriptProcessor.apply(this, args);
    latestProcessor = processor;
    return processor;
  };

  AudioContext.prototype.close = function () {
    const pending = closeQueue.shift();
    if (!pending) {
      const closed = originalClose.call(this);
      unheldCloses.push(closed);
      return closed;
    }
    heldCloses.push(pending);
    pending.started.resolve();
    return (async () => {
      await pending.gate.promise;
      await originalClose.call(this);
      pending.settled.resolve();
    })();
  };

  onTestFinished(async () => {
    for (const pending of closeQueue) {
      pending.gate.resolve();
    }
    for (const pending of heldCloses) {
      pending.gate.resolve();
    }
    await Promise.allSettled([
      ...unheldCloses,
      ...heldCloses.map((pending) => pending.settled.promise),
    ]);
    AudioContext.prototype.createScriptProcessor = originalCreateScriptProcessor;
    AudioContext.prototype.close = originalClose;
    if (originalGetUserMedia) {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", originalGetUserMedia);
    } else {
      Reflect.deleteProperty(navigator.mediaDevices, "getUserMedia");
    }
    for (const track of tracks) {
      track.stop();
    }
    await originalClose.call(fixtureContext);
  });

  return {
    holdNextClose(): CloseHandle {
      const entry: HeldCloseEntry = {
        gate: createDeferred<void>(),
        started: createDeferred<void>(),
        settled: createDeferred<void>(),
      };
      closeQueue.push(entry);
      return {
        started: entry.started.promise,
        release: () => entry.gate.resolve(),
        settled: entry.settled.promise,
      };
    },
    deliverPcmFrame() {
      if (!latestProcessor?.onaudioprocess) {
        throw new Error("Expected active ScriptProcessorNode");
      }
      const inputBuffer = fixtureContext.createBuffer(1, 4096, fixtureContext.sampleRate);
      inputBuffer.getChannelData(0).fill(0.25);
      latestProcessor.onaudioprocess({ inputBuffer } as AudioProcessingEvent);
    },
    endLatestTrack() {
      const track = tracks.at(-1);
      track?.dispatchEvent(new Event("ended"));
    },
  };
}
