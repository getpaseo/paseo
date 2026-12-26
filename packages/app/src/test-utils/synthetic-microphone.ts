import { onTestFinished } from "vitest";
import { createDeferred, type Deferred } from "./deferred";

export interface CloseHandle {
  started: Promise<void>;
  release: () => void;
  settled: Promise<void>;
}

interface HeldEntry {
  gate: Deferred<void>;
  started: Deferred<void>;
  settled: Deferred<void>;
}

export function installSyntheticMicrophone() {
  const fixtureContext = new AudioContext();
  const { stream } = fixtureContext.createMediaStreamDestination();
  const originalGetUserMedia = Object.getOwnPropertyDescriptor(
    navigator.mediaDevices,
    "getUserMedia",
  );
  const originalCreateMediaStreamSource = AudioContext.prototype.createMediaStreamSource;
  const originalCreateScriptProcessor = AudioContext.prototype.createScriptProcessor;
  const originalClose = AudioContext.prototype.close;
  const tracks: MediaStreamTrack[] = [];
  const closeQueue: HeldEntry[] = [];
  const heldCloses: HeldEntry[] = [];
  const permissionQueue: HeldEntry[] = [];
  const heldPermissions: HeldEntry[] = [];
  const unheldCloses: Array<Promise<void>> = [];
  let latestProcessor: ScriptProcessorNode | null = null;
  let failCreateMediaStreamSource = false;

  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => {
      const pending = permissionQueue.shift();
      if (pending) {
        heldPermissions.push(pending);
        pending.started.resolve();
        await pending.gate.promise;
      }
      const opening = stream.clone();
      tracks.push(...opening.getTracks());
      pending?.settled.resolve();
      return opening;
    },
  });

  AudioContext.prototype.createMediaStreamSource = function (...args) {
    if (failCreateMediaStreamSource) {
      throw new Error("MediaStreamAudioSourceNode unavailable");
    }
    return originalCreateMediaStreamSource.apply(this, args);
  };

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
    for (const pending of [...permissionQueue, ...heldPermissions, ...closeQueue, ...heldCloses]) {
      pending.gate.resolve();
    }
    await Promise.allSettled([
      ...unheldCloses,
      ...heldCloses.map((pending) => pending.settled.promise),
    ]);
    AudioContext.prototype.createMediaStreamSource = originalCreateMediaStreamSource;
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
    setFailCreateMediaStreamSource(value: boolean) {
      failCreateMediaStreamSource = value;
    },
    holdNextGetUserMedia(): CloseHandle {
      const entry: HeldEntry = {
        gate: createDeferred<void>(),
        started: createDeferred<void>(),
        settled: createDeferred<void>(),
      };
      permissionQueue.push(entry);
      return {
        started: entry.started.promise,
        release: () => entry.gate.resolve(),
        settled: entry.settled.promise,
      };
    },
    holdNextClose(): CloseHandle {
      const entry: HeldEntry = {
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
    deliverPcmFrame(sampleCount = 4096) {
      if (!latestProcessor?.onaudioprocess) {
        throw new Error("Expected active ScriptProcessorNode");
      }
      const inputBuffer = fixtureContext.createBuffer(1, sampleCount, fixtureContext.sampleRate);
      inputBuffer.getChannelData(0).fill(0.25);
      latestProcessor.onaudioprocess({ inputBuffer } as AudioProcessingEvent);
    },
    endLatestTrack() {
      const track = tracks.at(-1);
      track?.dispatchEvent(new Event("ended"));
    },
    getTracks: () => tracks.slice(),
  };
}
