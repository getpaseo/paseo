import type {
  DictationAudioSourceCallbacks,
  DictationAudioSourceController,
} from "./audio-source.types";

export declare function createDictationAudioSource(
  callbacks: DictationAudioSourceCallbacks,
): DictationAudioSourceController;
