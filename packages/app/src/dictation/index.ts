export { createDictationAudioSource } from "./audio-source";
export type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
  DictationAudioSourceStopOptions,
} from "./audio-source.types";
export { failDictationCapture } from "./capture-recovery";
export {
  createDaemonDictationTransportClient,
  type DaemonDictationClientSource,
} from "./daemon-transport-client";
export {
  DEFAULT_PCM_DICTATION_FORMAT,
  LocalAudioRecording,
  type AudioBufferReader,
  type LocalAudioRecordingOptions,
  type RecordingPhase,
} from "./local-audio-recording";
export {
  buildDictationRecordingWav,
  buildDictationRecordingWavParts,
  buildPcm16WavHeader,
  DEFAULT_DICTATION_WAV_SAMPLE_RATE,
  dictationRecordingFileName,
  parseDictationPcmSampleRate,
} from "./recording-wav";
export {
  DEFAULT_START_TIMEOUT_MS,
  DictationTranscriptionTransport,
  MAX_RETRY_ATTEMPTS,
  type DictationTranscriptionTransportOptions,
  type DictationTransportClient,
  type DictationTransportStreamEvent,
  type TransportEmptyReason,
  type TransportFailureCause,
  type TransportState,
  type TransportTimerScheduler,
} from "./transcription-transport";
