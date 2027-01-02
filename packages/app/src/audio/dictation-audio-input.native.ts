import type { DictationAudioInputController } from "./dictation-audio-input.types";
import { createNativeDictationAudioInputController } from "./native-dictation-audio-input";

const native: typeof import("@getpaseo/expo-two-way-audio") = require("@getpaseo/expo-two-way-audio");

export const dictationAudioInput: DictationAudioInputController =
  createNativeDictationAudioInputController(native);
