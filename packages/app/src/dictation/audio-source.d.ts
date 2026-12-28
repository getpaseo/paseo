import type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
} from "./audio-source.types";

export declare function createDictationAudioSource(
  config: DictationAudioSourceConfig,
): DictationAudioSourceController;
