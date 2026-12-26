import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { AudioCaptureStartError, type AudioCaptureStartFailure } from "@/audio";
import {
  createDaemonDictationTransportClient,
  DictationTranscriptionTransport,
  LocalAudioRecording,
  type RecordingPhase,
  type TransportState,
} from "@/dictation";
import { useDictationAudioSource } from "@/hooks/use-dictation-audio-source";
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

const IDLE_STATUS: DictationStatus = { kind: "idle" };
const RECORDING_STATUS: DictationStatus = { kind: "recording" };
const PAUSED_STATUS: DictationStatus = { kind: "paused" };
const UPLOADING_STATUS: DictationStatus = { kind: "uploading" };
const FAILED_STATUS: DictationStatus = { kind: "failed" };
const EMPTY_NO_AUDIO_STATUS: DictationStatus = { kind: "empty", reason: "no-audio" };
const EMPTY_NO_TRANSCRIPT_STATUS: DictationStatus = { kind: "empty", reason: "no-transcript" };
const IDLE_TRANSPORT_STATE: TransportState = { kind: "idle" };

export function awaitsDictationDecision(status: DictationStatus): boolean {
  return status.kind === "failed" || status.kind === "empty";
}

function deriveDictationStatus(input: {
  recordingPhase: RecordingPhase;
  transportState: TransportState;
  isStoppingCapture: boolean;
  interruptedReason: string | null;
}): DictationStatus {
  const { recordingPhase, transportState, isStoppingCapture, interruptedReason } = input;
  if (interruptedReason !== null) {
    return FAILED_STATUS;
  }
  if (recordingPhase === "paused") {
    return isStoppingCapture ? UPLOADING_STATUS : PAUSED_STATUS;
  }
  if (recordingPhase === "recording") {
    return isStoppingCapture ? UPLOADING_STATUS : RECORDING_STATUS;
  }
  if (recordingPhase === "stopped") {
    if (transportState.kind === "failed") {
      return FAILED_STATUS;
    }
    if (transportState.kind === "empty") {
      return transportState.reason === "no-audio"
        ? EMPTY_NO_AUDIO_STATUS
        : EMPTY_NO_TRANSCRIPT_STATUS;
    }
    return UPLOADING_STATUS;
  }
  return IDLE_STATUS;
}

export function useDictation(options: UseDictationOptions): UseDictationResult {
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
    createAudioSource,
    startTimeoutMs,
    scheduleTimer,
    random,
  } = options;

  const [recordingPhase, setRecordingPhase] = useState<RecordingPhase>("idle");
  const [hasBufferedAudio, setHasBufferedAudio] = useState(false);
  const [transportState, setTransportState] = useState<TransportState>(IDLE_TRANSPORT_STATE);
  const [isStoppingCapture, setIsStoppingCapture] = useState(false);
  const [interruptedReason, setInterruptedReason] = useState<string | null>(null);
  const [partialTranscript, setPartialTranscript] = useState("");
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [startError, setStartError] = useState<AudioCaptureStartFailure | null>(null);
  const clearStartError = useCallback(() => setStartError(null), []);
  const latestPartialTranscriptRef = useRef("");
  const isStoppingCaptureRef = useRef(false);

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

  const durationIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const attemptGuardRef = useRef(new AttemptGuard());
  // Cancelled when the target changes. Separate from transcription: cancelling that keeps a start.
  const startGuardRef = useRef(new AttemptGuard());
  // These guard the one microphone, so they stay held across a target change until it lets go.
  const actionGateRef = useRef({ starting: false, cancelling: false });
  // A confirm waits on stopping capture, so each target gets a gate of its own.
  const confirmGateRef = useRef({ busy: false });
  // A recorder hands over its last audio as it stops, after the stream was already cancelled.
  const discardsAudioRef = useRef(false);

  const recordingRef = useRef<LocalAudioRecording | null>(null);
  if (!recordingRef.current) {
    recordingRef.current = new LocalAudioRecording({ format: PCM_DICTATION_FORMAT });
  }

  const transportRef = useRef<DictationTranscriptionTransport | null>(null);
  if (!transportRef.current) {
    transportRef.current = new DictationTranscriptionTransport({
      client: null,
      createDictationId: generateMessageId,
      startTimeoutMs,
      scheduleTimer,
      random,
    });
  }

  const adaptedClient = useMemo(
    () => (client ? createDaemonDictationTransportClient(client) : null),
    [client],
  );

  const stopDurationTracking = useCallback(() => {
    if (durationIntervalRef.current) {
      clearInterval(durationIntervalRef.current);
      durationIntervalRef.current = null;
    }
  }, []);

  const startDurationTracking = useCallback(() => {
    if (!enableDuration || durationIntervalRef.current) {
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

  const reportError = useCallback((err: unknown, context?: string) => {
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
  }, []);

  const clearTranscriptState = useCallback(() => {
    latestPartialTranscriptRef.current = "";
    setPartialTranscript("");
  }, []);

  const deliverTranscript = useCallback(
    (text: string) => {
      stopDurationTracking();
      recordingRef.current!.discard();
      transportRef.current!.reset();
      setDuration(0);
      setError(null);
      setInterruptedReason(null);
      clearTranscriptState();
      onTranscriptRef.current?.(text, { requestId: generateMessageId() });
    },
    [clearTranscriptState, stopDurationTracking],
  );

  useLayoutEffect(() => {
    const recording = recordingRef.current!;
    const transport = transportRef.current!;

    const syncRecording = () => {
      setRecordingPhase(recording.getPhase());
      setHasBufferedAudio(recording.hasBufferedAudio());
    };

    const unsubscribeRecording = recording.subscribe(syncRecording);
    const unsubscribeTransport = transport.subscribe((next) => {
      setTransportState(next);

      if (next.kind === "completed") {
        deliverTranscript(next.text);
        return;
      }

      if (next.kind === "empty" && next.reason === "no-transcript") {
        const fallback = latestPartialTranscriptRef.current.trim();
        if (fallback.length > 0) {
          deliverTranscript(fallback);
        }
        return;
      }

      if (next.kind === "failed") {
        stopDurationTracking();
        const err = new Error(next.reason);
        onPermanentFailureRef.current?.(err, { requestId: generateMessageId() });
        reportError(err, "Failed to complete dictation");
      }
    });

    return () => {
      unsubscribeRecording();
      unsubscribeTransport();
    };
  }, [deliverTranscript, reportError, stopDurationTracking]);

  useLayoutEffect(() => {
    const transport = transportRef.current!;
    transport.setClient(adaptedClient);
    return () => {
      transport.setClient(null);
    };
  }, [adaptedClient]);

  useEffect(() => {
    if (!client) {
      return;
    }
    return client.on("dictation_stream_partial", (message) => {
      if (message.type !== "dictation_stream_partial") {
        return;
      }
      const activeDictationId = transportRef.current?.getActiveDictationId();
      if (!activeDictationId || message.payload.dictationId !== activeDictationId) {
        return;
      }
      const next = message.payload.text ?? "";
      latestPartialTranscriptRef.current = next;
      setPartialTranscript(next);
      onPartialTranscriptRef.current?.(next, { requestId: generateMessageId() });
    });
  }, [client]);

  const audio = useDictationAudioSource({
    createSource: createAudioSource,
    onPcmSegment: (pcm16) => {
      if (discardsAudioRef.current) {
        return;
      }
      recordingRef.current?.append(pcm16);
    },
    onError: (err) => {
      onErrorRef.current?.(err);
    },
    onInterruption: () => {
      stopDurationTracking();
      isStoppingCaptureRef.current = false;
      setIsStoppingCapture(false);

      const err = new Error("Dictation was interrupted by another audio source.");
      const recording = recordingRef.current!;
      transportRef.current!.cancel();

      if (recording.hasBufferedAudio()) {
        recording.stopAndSeal();
        setInterruptedReason(err.message);
        onPermanentFailureRef.current?.(err, { requestId: generateMessageId() });
        reportError(err, "Failed to complete dictation");
        return;
      }

      recording.stopAndDiscard();
      setDuration(0);
      reportError(err, "Failed to complete dictation");
    },
  });

  useEffect(() => {
    const recording = recordingRef.current!;
    if (audio.isPaused) {
      recording.pause();
    } else {
      recording.resume();
    }
  }, [audio.isPaused]);

  const audioStopRef = useRef(audio.stop);
  useEffect(() => {
    audioStopRef.current = audio.stop;
  }, [audio.stop]);

  const isRecordingActive = useCallback(() => {
    if (isStoppingCaptureRef.current) {
      return false;
    }
    const phase = recordingRef.current!.getPhase();
    return phase === "recording" || phase === "paused";
  }, []);

  const startDictation = useCallback(async () => {
    const recording = recordingRef.current!;
    const currentTransport = transportRef.current!.getState();
    if (
      actionGateRef.current.starting ||
      confirmGateRef.current.busy ||
      actionGateRef.current.cancelling ||
      isStoppingCaptureRef.current ||
      recording.getPhase() !== "idle" ||
      recording.hasBufferedAudio() ||
      currentTransport.kind === "failed" ||
      currentTransport.kind === "empty"
    ) {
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
    setInterruptedReason(null);
    clearTranscriptState();
    setDuration(0);

    let captureStarted = false;
    try {
      await audio.start();
      if (!startGuardRef.current.isCurrent(startId)) {
        await audio.stop().catch(() => undefined);
        return;
      }
      captureStarted = true;
      discardsAudioRef.current = false;
      recording.start();
      if (enableDuration) {
        startDurationTracking();
      }
    } catch (err) {
      await audio.stop().catch(() => undefined);
      if (!startGuardRef.current.isCurrent(startId)) {
        return;
      }
      stopDurationTracking();
      recording.stopAndDiscard();
      console.error("[useDictation] Failed to start dictation capture", err);
      setStartError(err instanceof AudioCaptureStartError ? err.reason : "startFailed");
      return;
    } finally {
      actionGateRef.current.starting = false;
    }

    if (captureStarted && startGuardRef.current.isCurrent(startId)) {
      transportRef.current!.attach(recording.asReader());
    }
  }, [
    audio,
    canStart,
    clearTranscriptState,
    enableDuration,
    startDurationTracking,
    stopDurationTracking,
  ]);

  const cancelDictation = useCallback(async () => {
    startGuardRef.current.cancel();
    attemptGuardRef.current.cancel();
    if (actionGateRef.current.cancelling) {
      return;
    }
    const recording = recordingRef.current!;
    const transport = transportRef.current!;
    if (
      recording.getPhase() === "idle" &&
      transport.getState().kind === "idle" &&
      !isStoppingCaptureRef.current
    ) {
      return;
    }

    actionGateRef.current.cancelling = true;
    discardsAudioRef.current = true;
    stopDurationTracking();
    setDuration(0);
    setError(null);
    setInterruptedReason(null);
    clearTranscriptState();

    const needsAudioStop =
      recording.getPhase() === "recording" || recording.getPhase() === "paused";
    try {
      transport.cancel();
      if (needsAudioStop) {
        await audio.stop();
      }
    } catch (err) {
      reportError(err, "Failed to cancel dictation");
    } finally {
      isStoppingCaptureRef.current = false;
      setIsStoppingCapture(false);
      recording.stopAndDiscard();
      actionGateRef.current.cancelling = false;
    }
  }, [audio, clearTranscriptState, reportError, stopDurationTracking]);

  const confirmDictation = useCallback(async () => {
    const gate = confirmGateRef.current;
    if (gate.busy) {
      return;
    }
    const recording = recordingRef.current!;
    const phase = recording.getPhase();
    if (phase !== "recording" && phase !== "paused") {
      return;
    }
    const confirmAllowed = canConfirm ? canConfirm() : true;
    if (!confirmAllowed) {
      return;
    }

    gate.busy = true;
    setError(null);
    stopDurationTracking();
    isStoppingCaptureRef.current = true;
    setIsStoppingCapture(true);

    const attemptId = attemptGuardRef.current.next();

    try {
      await audio.stop();
      if (!attemptGuardRef.current.isCurrent(attemptId)) {
        return;
      }
      recording.stopAndSeal();
      transportRef.current!.requestFinalizeWithFreshRetryBudget();
    } catch (err) {
      if (!attemptGuardRef.current.isCurrent(attemptId)) {
        return;
      }
      console.error("[useDictation] Failed while stopping dictation capture", err);
      recording.stopAndSeal();
      transportRef.current!.requestFinalizeWithFreshRetryBudget();
    } finally {
      isStoppingCaptureRef.current = false;
      setIsStoppingCapture(false);
      gate.busy = false;
    }
  }, [audio, canConfirm, stopDurationTracking]);

  const retryFailedDictation = useCallback(async () => {
    const recording = recordingRef.current!;
    if (!recording.hasBufferedAudio()) {
      return;
    }
    setError(null);
    setInterruptedReason(null);

    const transport = transportRef.current!;
    if (transport.getState().kind === "idle") {
      transport.attach(recording.asReader());
      return;
    }
    transport.requestFinalizeWithFreshRetryBudget();
  }, []);

  const discardFailedDictation = useCallback(() => {
    startGuardRef.current.cancel();
    attemptGuardRef.current.cancel();
    discardsAudioRef.current = true;
    stopDurationTracking();
    isStoppingCaptureRef.current = false;
    setIsStoppingCapture(false);
    setInterruptedReason(null);
    setDuration(0);
    setError(null);
    clearTranscriptState();
    transportRef.current!.cancel();
    recordingRef.current!.stopAndDiscard();
  }, [clearTranscriptState, stopDurationTracking]);

  const reset = useCallback(() => {
    stopDurationTracking();
    isStoppingCaptureRef.current = false;
    setIsStoppingCapture(false);
    setInterruptedReason(null);
    setDuration(0);
    setError(null);
    setStartError(null);
    clearTranscriptState();
    transportRef.current!.reset();
    recordingRef.current!.stopAndDiscard();
  }, [clearTranscriptState, stopDurationTracking]);

  // A transcript belongs to the conversation it was spoken to, so a target change drops the
  // recording, any upload in flight and whatever it had to say.
  const abandon = useCallback(() => {
    startGuardRef.current.cancel();
    attemptGuardRef.current.cancel();
    confirmGateRef.current = { busy: false };
    discardsAudioRef.current = true;
    const recording = recordingRef.current!;
    const phase = recording.getPhase();
    transportRef.current!.cancel();
    if (phase === "recording" || phase === "paused") {
      void audioStopRef.current().catch(() => undefined);
    }
    reset();
  }, [reset]);

  useLayoutEffect(() => abandon, [abandon, targetKey]);

  const status = deriveDictationStatus({
    recordingPhase,
    transportState,
    isStoppingCapture,
    interruptedReason,
  });
  const isRecording = status.kind === "recording" || status.kind === "paused";
  const isProcessing = status.kind === "uploading";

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
    status,
    recordingPhase,
    transportState,
    hasBufferedAudio,
    startDictation,
    cancelDictation,
    confirmDictation,
    retryFailedDictation,
    discardFailedDictation,
    reset,
  };
}

export type {
  DictationStatus,
  UseDictationOptions,
  UseDictationResult,
} from "./use-dictation.shared";
