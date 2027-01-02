import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { dictationAudioInput } from "@/audio";
import { outputMute } from "@/audio/output-mute";
import { saveLocalFile } from "@/utils/save-local-file";
import { appendTranscriptToDraft, subscribeHostClient } from "./app-bindings";
import { createDictationAudioSource } from "./audio-source";
import { createRecordingWake } from "./recording-wake";
import { createDictationStore } from "./store";

const acquireRecordingWake = createRecordingWake({
  activate: async (tag) => activateKeepAwakeAsync(tag),
  deactivate: async (tag) => deactivateKeepAwake(tag),
});

/** The dictations of this app. */
export const dictationStore = createDictationStore({
  createAudioSource: (config) => createDictationAudioSource(config),
  outputMute,
  acquireRecordingWake,
  saveLocalFile: (file) => saveLocalFile(file),
  subscribeHostClient,
  appendToDraft: appendTranscriptToDraft,
  subscribeInputFallback: (listener) => dictationAudioInput.subscribeFallback(listener),
});
