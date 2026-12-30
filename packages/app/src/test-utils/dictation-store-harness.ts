import { onTestFinished } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { OutputMute } from "@/audio/output-mute";
import {
  createDictationStore,
  selectDictation,
  type DictationNotice,
  type DictationStatus,
  type DictationStore,
  type DictationStoreDeps,
  type DictationTarget,
  type StartDictationInput,
} from "@/dictation";
import { createRecordingWake, type AcquireRecordingWake } from "@/dictation/recording-wake";
import {
  createFakeDictationAudioSource,
  type FakeDictationAudioSource,
} from "@/test-utils/fake-dictation-audio-source";
import type { FakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";
import type { LocalFilePayload } from "@/utils/save-local-file";

export interface FakeOutputMute extends OutputMute {
  calls: Array<"acquire" | "release">;
}

export function createFakeOutputMute(): FakeOutputMute {
  const calls: FakeOutputMute["calls"] = [];
  return {
    isSupported: true,
    calls,
    acquire() {
      calls.push("acquire");
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          calls.push("release");
        },
      };
    },
  };
}

export function dictationTarget(
  key: string,
  overrides: Partial<DictationTarget> = {},
): DictationTarget {
  return { key, sendsTo: key, open: null, ...overrides };
}

/** Attaches a composer that is on screen, and collects what it receives. */
export function openComposer(store: DictationStore, target: DictationTarget) {
  const received: Array<{ text: string; autoSend: boolean }> = [];
  const receiveTranscript = (text: string, { autoSend }: { autoSend: boolean }) => {
    received.push({ text, autoSend });
  };
  const attach = (isOnScreen: boolean) =>
    store.attachComposer(target, { isOnScreen, receiveTranscript });
  let detach = attach(true);
  const setOnScreen = (isOnScreen: boolean) => {
    detach();
    detach = attach(isOnScreen);
  };
  return {
    received,
    hide: () => setOnScreen(false),
    show: () => setOnScreen(true),
    close: () => detach(),
  };
}

export interface FakeRecordingWake {
  acquire: AcquireRecordingWake;
  activeTags: Set<string>;
  requested: string[];
  released: string[];
}

export function createFakeRecordingWake(): FakeRecordingWake {
  const activeTags = new Set<string>();
  const requested: string[] = [];
  const released: string[] = [];
  const acquire = createRecordingWake({
    async activate(tag) {
      requested.push(tag);
      activeTags.add(tag);
    },
    async deactivate(tag) {
      released.push(tag);
      activeTags.delete(tag);
    },
  });
  return { acquire, activeTags, requested, released };
}

export interface DictationStoreHarness {
  store: DictationStore;
  microphone: FakeDictationAudioSource;
  outputMute: FakeOutputMute;
  recordingWake: FakeRecordingWake;
  notices: DictationNotice[];
  savedFiles: LocalFilePayload[];
  drafts: Map<string, string>;
  input: (targetKey: string, overrides?: Partial<StartDictationInput>) => StartDictationInput;
  /** Records `bytes` for the target up to the moment its microphone lets go. */
  record: (targetKey: string, bytes: Uint8Array, autoSend?: boolean) => Promise<void>;
}

/** A dictation store with a hand-driven microphone and one host, reachable as "host". */
export function createDictationStoreHarness(
  daemon: FakeDictationDaemon,
  overrides: Partial<DictationStoreDeps> = {},
): DictationStoreHarness {
  const microphone = createFakeDictationAudioSource();
  const outputMute = createFakeOutputMute();
  const recordingWake = createFakeRecordingWake();
  const savedFiles: LocalFilePayload[] = [];
  const drafts = new Map<string, string>();
  const notices: DictationNotice[] = [];
  const store = createDictationStore({
    createAudioSource: microphone.factory,
    outputMute,
    acquireRecordingWake: recordingWake.acquire,
    saveLocalFile: async (file) => {
      savedFiles.push(file);
    },
    subscribeHostClient: (_serverId, listener) => {
      listener(daemon.client);
      return () => {};
    },
    appendToDraft: ({ draftKey, text }) => {
      drafts.set(draftKey, `${drafts.get(draftKey) ?? ""}${text}`);
    },
    ...overrides,
  });
  store.subscribeNotices((notice) => notices.push(notice));

  // A recording left running would keep its timer and publish into the next test.
  onTestFinished(async () => {
    const targetKeys = Object.keys(store.getState().sessionsByTargetKey);
    await Promise.all(targetKeys.map((targetKey) => store.cancel(targetKey)));
  });

  const input: DictationStoreHarness["input"] = (targetKey, inputOverrides) => ({
    target: dictationTarget(targetKey),
    serverId: "host",
    muteOutput: false,
    ...inputOverrides,
  });

  return {
    store,
    microphone,
    outputMute,
    recordingWake,
    notices,
    savedFiles,
    drafts,
    input,
    async record(targetKey, bytes, autoSend = false) {
      await store.start(input(targetKey));
      microphone.emitPcm(bytes);
      await store.confirm(targetKey, { autoSend });
    },
  };
}

export function dictationStatusOf(store: DictationStore, targetKey: string): string {
  return selectDictation(store.getState(), targetKey).status.kind;
}

export function whenDictationStatus(
  store: DictationStore,
  targetKey: string,
  kind: DictationStatus["kind"],
): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (dictationStatusOf(store, targetKey) !== kind) return;
      unsubscribe();
      resolve();
    };
    const unsubscribe = store.subscribe(check);
    check();
  });
}

/** The app keeps the full client. Dictation only calls the part the fake daemon answers. */
export function asDaemonClient(daemon: FakeDictationDaemon): DaemonClient {
  return daemon.client as DaemonClient;
}
