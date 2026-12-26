import { Buffer } from "buffer";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { AudioCaptureStartError, type AudioCaptureStartFailure } from "@/audio";
import { outputMute as defaultOutputMute, type OutputMute } from "@/audio/output-mute";
import type { DictationAudioSourceStopOptions } from "@/dictation";
import { createDictationMuteController } from "@/dictation/audio-source-mute";
import { DictationStreamSender } from "@/dictation/dictation-stream-sender";
import { buildDictationRecordingWav, dictationRecordingFileName } from "@/dictation/recording-wav";
import { completeDictation } from "@/dictation/result";
import { useDictationAudioSource } from "@/hooks/use-dictation-audio-source";
import { saveFileToDevice } from "@/stores/download-store";
import { generateMessageId } from "@/types/stream";
import { AttemptGuard } from "@/utils/attempt-guard";
import {
  DURATION_TICK_MS,
  PCM_DICTATION_FORMAT,
  toError,
  type DictationStatus,
  type UseDictationOptions,
  type UseDictationResult,
} from "./use-dictation.shared";

const IDLE: DictationStatus = { kind: "idle" };

export function awaitsDictationDecision(status: DictationStatus) {
  return status.kind === "failed" || status.kind === "empty";
}

export function useDictation(
  options: UseDictationOptions & { outputMute?: OutputMute },
): UseDictationResult {
  const { t } = useTranslation();
  const {
    targetKey,
    client,
    onTranscript,
    onPartialTranscript,
    onError,
    onPermanentFailure,
    canStart,
    canConfirm,
    enableDuration = false,
    muteAudioWhileDictating,
    outputMute = defaultOutputMute,
  } = options;

  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [partialTranscript, setPartialTranscript] = useState("");
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [startError, setStartError] = useState<AudioCaptureStartFailure | null>(null);
  const clearStartError = useCallback(() => setStartError(null), []);
  const [status, setStatus] = useState<DictationStatus>(IDLE);
  const latestPartialTranscriptRef = useRef("");

  const onTranscriptRef = useRef(onTranscript);
  useEffect(() => {
    onTranscriptRef.current = onTranscript;
  }, [onTranscript]);

  const onPartialTranscriptRef = useRef(onPartialTranscript);
  useEffect(() => {
    onPartialTranscriptRef.current = onPartialTranscript;
  }, [onPartialTranscript]);

  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  const onPermanentFailureRef = useRef(onPermanentFailure);
  useEffect(() => {
    onPermanentFailureRef.current = onPermanentFailure;
  }, [onPermanentFailure]);

  const isRecordingRef = useRef(isRecording);
  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);
  const isRecordingActive = useCallback(() => isRecordingRef.current, []);

  const isProcessingRef = useRef(isProcessing);
  useEffect(() => {
    isProcessingRef.current = isProcessing;
  }, [isProcessing]);

  // duration is used for UI only; no need to mirror into a ref.

  const durationIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const attemptGuardRef = useRef(new AttemptGuard());
  // Cancelled when the target changes. Separate from transcription: cancelling that keeps a start.
  const startGuardRef = useRef(new AttemptGuard());
  // These guard the one microphone, so they stay held across a target change until it lets go.
  const actionGateRef = useRef({ starting: false, cancelling: false });
  // A confirm waits on the host, so each target gets a gate of its own.
  const confirmGateRef = useRef({ busy: false });
  // A recorder hands over its last audio as it stops, after the stream was already cancelled.
  const discardsAudioRef = useRef(false);

  const senderRef = useRef<DictationStreamSender | null>(null);
  if (!senderRef.current) {
    senderRef.current = new DictationStreamSender({
      client,
      format: PCM_DICTATION_FORMAT,
      createDictationId: generateMessageId,
    });
  }
  useEffect(() => {
    senderRef.current?.setClient(client);
  }, [client]);

  const stopDurationTracking = useCallback(() => {
    if (durationIntervalRef.current) {
      clearInterval(durationIntervalRef.current);
      durationIntervalRef.current = null;
    }
  }, []);

  const startDurationTracking = useCallback(() => {
    if (!enableDuration) {
      return;
    }
    if (durationIntervalRef.current) {
      return;
    }
    durationIntervalRef.current = setInterval(() => {
      setDuration((prev) => prev + 1);
    }, DURATION_TICK_MS);
  }, [enableDuration]);

  useEffect(() => {
    if (!enableDuration) {
      stopDurationTracking();
      setDuration(0);
    }
  }, [enableDuration, stopDurationTracking]);

  const reportError = useCallback(
    (err: unknown, context?: string) => {
      const normalized = toError(err);
      if (normalized.name === "AttemptCancelledError") {
        return;
      }
      if (context) {
        console.error(`[useDictation] ${context}`, normalized);
      } else {
        console.error("[useDictation]", normalized);
      }
      setError(normalized.message);
      onErrorRef.current?.(normalized);
    },
    [setError],
  );

  const clearTranscriptState = useCallback(() => {
    latestPartialTranscriptRef.current = "";
    setPartialTranscript("");
  }, []);

  const clearStreamingState = useCallback(() => {
    senderRef.current?.clearAll();
    clearTranscriptState();
  }, [clearTranscriptState]);

  const startNewStream = useCallback(async (reason: string) => {
    await senderRef.current?.restartStream(reason);
  }, []);

  const ensureFinalTranscript = useCallback(async (finalSeq: number): Promise<string> => {
    const result = await senderRef.current!.finish(finalSeq);
    return result.text;
  }, []);

  useEffect(() => {
    if (!client) {
      return;
    }
    return client.subscribeConnectionStatus((next) => {
      if (next.status !== "connected") {
        return;
      }
      if (!isRecordingRef.current) {
        return;
      }
      void startNewStream("reconnect").catch((err) => {
        reportError(err, "Failed to restart dictation stream after reconnect");
      });
    });
  }, [client, reportError, startNewStream]);

  useEffect(() => {
    if (!client) {
      return;
    }
    return client.on("dictation_stream_partial", (message) => {
      if (message.type !== "dictation_stream_partial") {
        return;
      }
      const activeDictationId = senderRef.current?.getDictationId();
      if (!activeDictationId) {
        return;
      }
      if (message.payload.dictationId !== activeDictationId) {
        return;
      }
      const next = message.payload.text ?? "";
      latestPartialTranscriptRef.current = next;
      setPartialTranscript(next);
      onPartialTranscriptRef.current?.(next, { requestId: generateMessageId() });
    });
  }, [client]);

  const handleStreamingTranscriptionSuccess = useCallback(
    (text: string, requestId: string) => {
      setIsProcessing(false);
      isProcessingRef.current = false;
      const result = completeDictation({
        finalText: text,
        partialText: latestPartialTranscriptRef.current,
        recording: senderRef.current!,
      });
      if (result.kind === "empty") {
        setStatus(result);
        return;
      }
      setDuration(0);
      setStatus(IDLE);
      clearTranscriptState();
      onTranscriptRef.current?.(result.text, { requestId });
    },
    [clearTranscriptState],
  );

  const handleDictationFailure = useCallback(
    (failure: unknown) => {
      const normalized = toError(failure);
      const failureId = generateMessageId();
      stopDurationTracking();
      setIsProcessing(false);
      isProcessingRef.current = false;
      isRecordingRef.current = false;
      setIsRecording(false);

      if (senderRef.current?.hasSegments()) {
        setStatus({ kind: "failed" });
        onPermanentFailureRef.current?.(normalized, { requestId: failureId });
      } else {
        setStatus(IDLE);
      }

      reportError(normalized, "Failed to complete dictation");
    },
    [reportError, stopDurationTracking],
  );

  const muteAudioWhileDictatingRef = useRef(muteAudioWhileDictating);
  muteAudioWhileDictatingRef.current = muteAudioWhileDictating;

  const muteControllerRef = useRef<ReturnType<typeof createDictationMuteController> | null>(null);
  if (!muteControllerRef.current) {
    muteControllerRef.current = createDictationMuteController({
      outputMute,
      isEnabled: () => muteAudioWhileDictatingRef.current,
    });
  }

  const audio = useDictationAudioSource({
    onPcmSegment: (pcm16) => {
      if (discardsAudioRef.current) {
        return;
      }
      senderRef.current?.enqueueSegment(
        Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).toString("base64"),
      );
    },
    onError: (err) => {
      onErrorRef.current?.(err);
    },
    onInterruption: () => {
      muteControllerRef.current!.handleInterruption(() => {
        discardsAudioRef.current = true;
        try {
          senderRef.current?.cancel();
        } catch {
          // no-op
        }
        handleDictationFailure(new Error("Dictation was interrupted by another audio source."));
      });
    },
  });
  const { start: rawStartAudio, stop: rawStopAudio } = audio;
  const startAudio = useCallback(
    () => muteControllerRef.current!.start(rawStartAudio),
    [rawStartAudio],
  );
  const stopAudio = useCallback(
    (stopOptions?: DictationAudioSourceStopOptions) =>
      muteControllerRef.current!.stop(() => rawStopAudio(stopOptions)),
    [rawStopAudio],
  );
  const audioStopRef = useRef(stopAudio);
  audioStopRef.current = stopAudio;

  const startDictation = useCallback(async () => {
    if (
      status.kind === "empty" ||
      actionGateRef.current.starting ||
      confirmGateRef.current.busy ||
      actionGateRef.current.cancelling
    ) {
      return;
    }
    if (isRecordingRef.current || isProcessingRef.current) {
      return;
    }
    const startAllowed = canStart ? canStart() : true;
    if (!startAllowed) {
      return;
    }

    actionGateRef.current.starting = true;
    const startId = startGuardRef.current.next();
    setError(null);
    setStartError(null);
    setPartialTranscript("");
    setDuration(0);
    setIsProcessing(false);
    setStatus({ kind: "recording" });
    clearStreamingState();

    let captureStarted = false;
    try {
      await startAudio();
      if (!startGuardRef.current.isCurrent(startId)) {
        discardsAudioRef.current = true;
        await stopAudio({ discard: true });
        return;
      }
      captureStarted = true;
      discardsAudioRef.current = false;
      isRecordingRef.current = true;
      setIsRecording(true);
      if (enableDuration) {
        startDurationTracking();
      }
      if (client?.isConnected) {
        await startNewStream("start");
      }
    } catch (err) {
      discardsAudioRef.current = true;
      await stopAudio({ discard: true }).catch(() => undefined);
      if (!startGuardRef.current.isCurrent(startId)) {
        return;
      }
      stopDurationTracking();
      isRecordingRef.current = false;
      setIsRecording(false);
      setStatus(IDLE);
      if (captureStarted) {
        reportError(err, "Failed to start dictation stream");
      } else {
        console.error("[useDictation] Failed to start dictation capture", err);
        setStartError(err instanceof AudioCaptureStartError ? err.reason : "startFailed");
      }
    } finally {
      actionGateRef.current.starting = false;
    }
  }, [
    status,
    startAudio,
    stopAudio,
    canStart,
    clearStreamingState,
    client,
    enableDuration,
    reportError,
    startDurationTracking,
    startNewStream,
    stopDurationTracking,
  ]);

  const cancelDictation = useCallback(async () => {
    attemptGuardRef.current.cancel();
    if (actionGateRef.current.cancelling) {
      return;
    }
    if (!isRecordingRef.current && !isProcessingRef.current) {
      return;
    }
    actionGateRef.current.cancelling = true;
    stopDurationTracking();
    setDuration(0);
    setError(null);

    try {
      discardsAudioRef.current = true;
      try {
        senderRef.current?.cancel();
      } catch {
        // no-op
      }
      await stopAudio({ discard: true });
    } catch (err) {
      reportError(err, "Failed to cancel dictation");
    } finally {
      isRecordingRef.current = false;
      setIsRecording(false);
      setIsProcessing(false);
      isProcessingRef.current = false;
      setStatus(IDLE);
      clearStreamingState();
      actionGateRef.current.cancelling = false;
    }
  }, [stopAudio, clearStreamingState, reportError, stopDurationTracking]);

  const confirmDictation = useCallback(async () => {
    const gate = confirmGateRef.current;
    if (gate.busy) {
      return;
    }
    if (!isRecordingRef.current || isProcessingRef.current) {
      return;
    }
    const confirmAllowed = canConfirm ? canConfirm() : true;
    if (!confirmAllowed) {
      return;
    }

    gate.busy = true;
    setError(null);
    stopDurationTracking();
    setIsProcessing(true);
    isProcessingRef.current = true;

    const attemptId = attemptGuardRef.current.next();

    try {
      await stopAudio();
      attemptGuardRef.current.assertCurrent(attemptId);

      setStatus({ kind: "uploading" });
      isRecordingRef.current = false;
      setIsRecording(false);

      const finalSeq = senderRef.current?.getFinalSeq() ?? -1;
      if (finalSeq < 0) {
        handleStreamingTranscriptionSuccess("", generateMessageId());
        return;
      }

      const transcriptText = await ensureFinalTranscript(finalSeq);
      attemptGuardRef.current.assertCurrent(attemptId);
      handleStreamingTranscriptionSuccess(transcriptText, generateMessageId());
    } catch (err) {
      if (!attemptGuardRef.current.isCurrent(attemptId)) {
        return;
      }
      handleDictationFailure(err);
    } finally {
      gate.busy = false;
    }
  }, [
    stopAudio,
    canConfirm,
    handleDictationFailure,
    handleStreamingTranscriptionSuccess,
    stopDurationTracking,
    ensureFinalTranscript,
  ]);

  const retryFailedDictation = useCallback(async () => {
    if (!senderRef.current?.hasSegments()) {
      return;
    }
    setError(null);
    setStatus({ kind: "uploading" });
    setIsProcessing(true);
    isProcessingRef.current = true;

    const attemptId = attemptGuardRef.current.next();

    try {
      if (!client?.isConnected) {
        throw new Error(t("common.errors.daemonClientDisconnected"));
      }
      senderRef.current.resetStreamForReplay();
      const finalSeq = senderRef.current.getFinalSeq();
      const text = await ensureFinalTranscript(finalSeq);
      attemptGuardRef.current.assertCurrent(attemptId);
      handleStreamingTranscriptionSuccess(text, generateMessageId());
    } catch (err) {
      if (!attemptGuardRef.current.isCurrent(attemptId)) {
        return;
      }
      handleDictationFailure(err);
    }
  }, [
    client,
    ensureFinalTranscript,
    handleDictationFailure,
    handleStreamingTranscriptionSuccess,
    t,
  ]);

  const saveFailedDictation = useCallback(async () => {
    const segments = senderRef.current?.getSegments() ?? [];
    if (segments.length === 0) {
      return;
    }
    try {
      await saveFileToDevice({
        bytes: buildDictationRecordingWav(segments),
        fileName: dictationRecordingFileName(),
        mimeType: "audio/wav",
      });
    } catch (err) {
      reportError(err, "Failed to save dictation recording");
    }
  }, [reportError]);

  const discardFailedDictation = useCallback(() => {
    setIsProcessing(false);
    isProcessingRef.current = false;
    setDuration(0);
    setStatus(IDLE);
    setError(null);
    clearStreamingState();
  }, [clearStreamingState]);

  const reset = useCallback(() => {
    setIsRecording(false);
    isRecordingRef.current = false;
    setIsProcessing(false);
    isProcessingRef.current = false;
    stopDurationTracking();
    setDuration(0);
    setError(null);
    setStartError(null);
    setStatus(IDLE);
    clearStreamingState();
  }, [clearStreamingState, stopDurationTracking]);

  // A transcript belongs to the conversation it was spoken to, so a target change drops the
  // recording, any upload in flight and whatever it had to say.
  const abandon = useCallback(() => {
    startGuardRef.current.cancel();
    attemptGuardRef.current.cancel();
    confirmGateRef.current = { busy: false };
    discardsAudioRef.current = true;
    senderRef.current?.cancel();
    if (isRecordingRef.current) {
      void audioStopRef.current({ discard: true }).catch(() => undefined);
    }
    muteControllerRef.current?.release();
    reset();
  }, [reset]);

  useLayoutEffect(() => abandon, [abandon, targetKey]);

  // The cleanup above drops the recording on unmount too, and the audio source stops itself.
  // Only the sender and any lingering mute claim remain to release.
  useEffect(
    () => () => {
      muteControllerRef.current?.release();
      senderRef.current?.dispose();
    },
    [],
  );

  return {
    isRecording,
    isRecordingActive,
    isProcessing,
    partialTranscript,
    volume: audio.volume,
    duration,
    error,
    startError,
    clearStartError,
    status: status.kind === "recording" && audio.isPaused ? { kind: "paused" } : status,
    startDictation,
    cancelDictation,
    confirmDictation,
    retryFailedDictation,
    saveFailedDictation,
    discardFailedDictation,
    reset,
  };
}

export type {
  DictationStatus,
  UseDictationOptions,
  UseDictationResult,
} from "./use-dictation.shared";
