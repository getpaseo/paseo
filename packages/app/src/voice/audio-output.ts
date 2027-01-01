import type { AudioOutput } from "@getpaseo/expo-two-way-audio";

export type { AudioOutput };

/** Choosing the voice output by hand exists on Android only. */
export const canChooseAudioOutput = false;

export function getAudioOutputs(): AudioOutput[] {
  return [];
}

export function setAudioOutput(_id: number): void {}
