import { getAudioOutputs, setAudioOutput, type AudioOutput } from "@getpaseo/expo-two-way-audio";
import { Platform } from "react-native";

export const canChooseAudioOutput = Platform.OS === "android";

export { getAudioOutputs, setAudioOutput, type AudioOutput };
