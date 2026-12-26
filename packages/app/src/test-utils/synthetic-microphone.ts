import { onTestFinished } from "vitest";
import { createDeferred, type Deferred } from "@/test-utils/deferred";

export interface CloseHandle {
  started: Promise<void>;
  release: () => void;
  settled: Promise<void>;
}

export interface PermissionHandle {
  stream: MediaStream;
  release: () => void;
}

interface HeldCloseEntry {
  gate: Deferred<void>;
  started: Deferred<void>;
  settled: Deferred<void>;
}

export interface SyntheticMicrophone {
  readonly openedStreams: readonly MediaStream[];
  readonly openedContexts: readonly AudioContext[];
  holdNextPermission(): PermissionHandle;
  holdNextClose(): CloseHandle;
  latestProcessor(): ScriptProcessorNode;
  deliverPcmFrame(target?: ScriptProcessorNode): void;
  endLatestTrack(): void;
}

/**
 * Installs a synthetic Web Audio microphone onto `navigator.mediaDevices.getUserMedia`
 * and `AudioContext` for browser tests, restoring everything on test finish.
 */
export function installSyntheticMicrophone(): SyntheticMicrophone {
  const fixtureContext = new AudioContext();
  const { stream } = fixtureContext.createMediaStreamDestination();
  const originalGetUserMedia = Object.getOwnPropertyDescriptor(
    navigator.mediaDevices,
    "getUserMedia",
  );
  const OriginalAudioContext = window.AudioContext;
  const originalCreateScriptProcessor = OriginalAudioContext.prototype.createScriptProcessor;
  const originalClose = OriginalAudioContext.prototype.close;
  const openedStreams: MediaStream[] = [];
  const openedContexts: AudioContext[] = [];
  const tracks: MediaStreamTrack[] = [];
  const permissionQueue: Array<{ gate: Deferred<void>; stream: MediaStream }> = [];
  const closeQueue: HeldCloseEntry[] = [];
  const heldCloses: HeldCloseEntry[] = [];
  const unheldCloses: Array<Promise<void>> = [];
  let latestProcessor: ScriptProcessorNode | null = null;

  const openClonedStream = () => {
    const opening = stream.clone();
    openedStreams.push(opening);
    tracks.push(...opening.getTracks());
    return opening;
  };

  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => {
      const held = permissionQueue.shift();
      if (!held) return openClonedStream();
      await held.gate.promise;
      return held.stream;
    },
  });

  window.AudioContext = class TrackedAudioContext extends OriginalAudioContext {
    constructor(options?: AudioContextOptions) {
      super(options);
      openedContexts.push(this);
    }
  };

  OriginalAudioContext.prototype.createScriptProcessor = function (...args) {
    const processor = originalCreateScriptProcessor.apply(this, args);
    latestProcessor = processor;
    return processor;
  };

  OriginalAudioContext.prototype.close = function () {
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
    for (const pending of permissionQueue) pending.gate.resolve();
    for (const pending of [...closeQueue, ...heldCloses]) pending.gate.resolve();
    await Promise.allSettled([
      ...unheldCloses,
      ...heldCloses.map((pending) => pending.settled.promise),
    ]);
    window.AudioContext = OriginalAudioContext;
    OriginalAudioContext.prototype.createScriptProcessor = originalCreateScriptProcessor;
    OriginalAudioContext.prototype.close = originalClose;
    if (originalGetUserMedia) {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", originalGetUserMedia);
    } else {
      Reflect.deleteProperty(navigator.mediaDevices, "getUserMedia");
    }
    for (const track of [...tracks, ...stream.getTracks()]) track.stop();
    await originalClose.call(fixtureContext);
  });

  return {
    openedStreams,
    openedContexts,
    holdNextPermission(): PermissionHandle {
      const entry = { gate: createDeferred<void>(), stream: openClonedStream() };
      permissionQueue.push(entry);
      return { stream: entry.stream, release: () => entry.gate.resolve() };
    },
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
    latestProcessor(): ScriptProcessorNode {
      if (!latestProcessor) {
        throw new Error("Expected active ScriptProcessorNode");
      }
      return latestProcessor;
    },
    deliverPcmFrame(target?: ScriptProcessorNode) {
      const processor = target ?? latestProcessor;
      if (!processor?.onaudioprocess) {
        throw new Error("Expected active ScriptProcessorNode");
      }
      const inputBuffer = fixtureContext.createBuffer(1, 4096, fixtureContext.sampleRate);
      inputBuffer.getChannelData(0).fill(0.25);
      processor.onaudioprocess({ inputBuffer } as AudioProcessingEvent);
    },
    endLatestTrack() {
      tracks.at(-1)?.dispatchEvent(new Event("ended"));
    },
  };
}
