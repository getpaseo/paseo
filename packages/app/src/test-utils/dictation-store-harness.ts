import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { OutputMute } from "@/audio/output-mute";
import {
  createDictationStore,
  selectDictation,
  type DictationNotice,
  type DictationStatus,
  type DictationStore,
  type DictationStoreDeps,
  type StartDictationInput,
} from "@/dictation";
import {
  createFakeDictationAudioSource,
  type FakeDictationAudioSource,
} from "@/test-utils/fake-dictation-audio-source";
import type { FakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";
import type { LocalFilePayload } from "@/utils/save-local-file";

export interface FakeOutputMute extends OutputMute {
  calls: Array<"mute" | "restore">;
}

export function createFakeOutputMute(): FakeOutputMute {
  const calls: FakeOutputMute["calls"] = [];
  return {
    isSupported: true,
    calls,
    async mute() {
      calls.push("mute");
    },
    async restore() {
      calls.push("restore");
    },
  };
}

export interface DictationStoreHarness {
  store: DictationStore;
  microphone: FakeDictationAudioSource;
  outputMute: FakeOutputMute;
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
  const savedFiles: LocalFilePayload[] = [];
  const drafts = new Map<string, string>();
  const notices: DictationNotice[] = [];
  const store = createDictationStore({
    createAudioSource: microphone.factory,
    outputMute,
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

  const input: DictationStoreHarness["input"] = (targetKey, inputOverrides) => ({
    targetKey,
    serverId: "host",
    home: { draftKey: `draft:${targetKey}`, open: null },
    muteOutput: false,
    ...inputOverrides,
  });

  return {
    store,
    microphone,
    outputMute,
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
