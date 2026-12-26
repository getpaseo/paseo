import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { AudioCaptureStartError, type AudioCaptureStartFailure } from "@/audio";
import { outputMute as defaultOutputMute, type OutputMute } from "@/audio/output-mute";
import {
  createDaemonDictationTransportClient,
  createDictationAudioSource as defaultCreateDictationAudioSource,
  DictationTranscriptionTransport,
  failDictationCapture,
  LocalAudioRecording,
  type DictationAudioSourceStopOptions,
  type DictationTransportClient,
  type RecordingPhase,
  type TransportEmptyReason,
  type TransportState,
} from "@/dictation";
import { createDictationMuteController } from "@/dictation/audio-source-mute";
import { useDictationAudioSource } from "@/hooks/use-dictation-audio-source";
import { generateMessageId } from "@/types/stream";
import { AttemptCancelledError, AttemptGuard } from "@/utils/attempt-guard";
import {
  DURATION_TICK_MS,
  toError,
  type DictationClient,
  type DictationStatus,
  type UseDictationOptions,
  type UseDictationResult,
} from "./use-dictation.shared";

const IDLE_STATUS: DictationStatus = { kind: "idle" };
const RECORDING_STATUS: DictationStatus = { kind: "recording" };
const PAUSED_STATUS: DictationStatus = { kind: "paused" };
const UPLOADING_STATUS: DictationStatus = { kind: "uploading" };
const EMPTY_STATUS: Record<TransportEmptyReason, DictationStatus> = {
  "no-audio": { kind: "empty", reason: "no-audio" },
  "no-transcript": { kind: "empty", reason: "no-transcript" },
};
const IDLE_TRANSPORT_STATE: TransportState = { kind: "idle" };
const INTERRUPTION_REASON = "Dictation was interrupted by another audio source.";

function isTransportProcessingWhenStopped(kind: TransportState["kind"]): boolean {
  return (
    kind === "waiting_for_connection" ||
    kind === "starting" ||
    kind === "streaming" ||
    kind === "retrying" ||
    kind === "finalizing"
  );
}

function deriveDictationStatus(input: {
  isRecording: boolean;
  isConfirmingAudioStop: boolean;
  isPaused: boolean;
  recordingPhase: RecordingPhase;
  transportState: TransportState;
}): DictationStatus {
  if (input.isConfirmingAudioStop) {
    return UPLOADING_STATUS;
  }
  if (input.isRecording) {
    return input.isPaused || input.recordingPhase === "paused" ? PAUSED_STATUS : RECORDING_STATUS;
  }
  if (input.transportState.kind === "empty") {
    return EMPTY_STATUS[input.transportState.reason];
  }
  if (input.transportState.kind === "failed") {
    const { cause, reason } = input.transportState;
    return { kind: "failed", cause, reason };
  }
  if (input.recordingPhase === "stopped" && input.transportState.kind === "paused_after_retries") {
    return { kind: "failed", cause: "transcription", reason: input.transportState.reason };
  }
  if (
    input.recordingPhase === "stopped" &&
    isTransportProcessingWhenStopped(input.transportState.kind)
  ) {
    return UPLOADING_STATUS;
  }
  return IDLE_STATUS;
}

export function awaitsDictationDecision(status: DictationStatus) {
  return status.kind === "failed" || status.kind === "empty";
}

export function useDictation(
  options: UseDictationOptions & {
    outputMute?: OutputMute;
    createAudioSource?: typeof defaultCreateDictationAudioSource;
  },
): UseDictationResult {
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
    createAudioSource = defaultCreateDictationAudioSource,
  } = options;

  const [isRecording, setIsRecording] = useState(false);
  const [isConfirmingAudioStop, setIsConfirmingAudioStop] = useState(false);
  const [recordingPhase, setRecordingPhase] = useState<RecordingPhase>("idle");
  const [hasBufferedAudio, setHasBufferedAudio] = useState(false);
  const [transportState, setTransportState] = useState<TransportState>(IDLE_TRANSPORT_STATE);
  const [partialTranscript, setPartialTranscript] = useState("");
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [startError, setStartError] = useState<AudioCaptureStartFailure | null>(null);
  const clearStartError = useCallback(() => setStartError(null), []);
  const hasNonIdleStateRef = useRef(false);
  hasNonIdleStateRef.current =
    isRecording ||
    isConfirmingAudioStop ||
    recordingPhase !== "idle" ||
    hasBufferedAudio ||
    transportState.kind !== "idle" ||
    partialTranscript !== "" ||
    duration !== 0 ||
    error !== null ||
    startError !== null;

  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const onPartialTranscriptRef = useRef(onPartialTranscript);
  onPartialTranscriptRef.current = onPartialTranscript;

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const onPermanentFailureRef = useRef(onPermanentFailure);
  onPermanentFailureRef.current = onPermanentFailure;

  const isRecordingRef = useRef(isRecording);
  isRecordingRef.current = isRecording;

  const durationIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const attemptGuardRef = useRef(new AttemptGuard());
  // Cancelled when the target changes. Separate from transcription: cancelling that keeps a start.
  const startGuardRef = useRef(new AttemptGuard());
  // These guard the one microphone, so they stay held across a target change until it lets go.
  const actionGateRef = useRef({ starting: false, cancelling: false });
  // A confirm waits on the stop drain, so each target gets a gate of its own.
  const confirmGateRef = useRef({ busy: false });

  const isRecordingActive = useCallback(
    () => isRecordingRef.current && !confirmGateRef.current.busy,
    [],
  );

  const recordingRef = useRef<LocalAudioRecording | null>(null);
  if (!recordingRef.current) {
    recordingRef.current = new LocalAudioRecording();
  }

  const lastClientSourceRef = useRef<DictationClient | null>(null);
  const transportClientRef = useRef<DictationTransportClient | null>(null);
  if (lastClientSourceRef.current !== client) {
    lastClientSourceRef.current = client;
    transportClientRef.current = client ? createDaemonDictationTransportClient(client) : null;
  }

  const transportRef = useRef<DictationTranscriptionTransport | null>(null);
  if (!transportRef.current) {
    transportRef.current = new DictationTranscriptionTransport({
      client: null,
      createDictationId: generateMessageId,
    });
  }

  const isProcessingNow = useCallback(() => {
    if (confirmGateRef.current.busy) {
      return true;
    }
    if (isRecordingRef.current) {
      return false;
    }
    const recording = recordingRef.current!;
    const transport = transportRef.current!;
    return recording.isSealed() && isTransportProcessingWhenStopped(transport.getState().kind);
  }, []);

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

  const reportError = useCallback((err: unknown, context: string) => {
    const normalized = toError(err);
    if (normalized.name === "AttemptCancelledError") {
      return;
    }
    console.error(`[useDictation] ${context}`, normalized);
    hasNonIdleStateRef.current = true;
    setError(normalized.message);
    onErrorRef.current?.(normalized);
  }, []);

  useEffect(() => {
    transportRef.current?.setClient(transportClientRef.current);
  }, [client]);

  useEffect(() => {
    const recording = recordingRef.current!;
    const transport = transportRef.current!;

    const syncRecording = () => {
      setRecordingPhase(recording.getPhase());
      setHasBufferedAudio(recording.hasBufferedAudio());
    };
    syncRecording();
    const unsubscribeRecording = recording.subscribe(syncRecording);

    const handleTransportState = (next: TransportState) => {
      if (next.kind === "completed") {
        stopDurationTracking();
        recording.discard();
        transport.reset();
        isRecordingRef.current = false;
        setIsRecording(false);
        confirmGateRef.current = { busy: false };
        setIsConfirmingAudioStop(false);
        setDuration(0);
        setError(null);
        setPartialTranscript("");
        setTransportState(IDLE_TRANSPORT_STATE);
        onTranscriptRef.current?.(next.text, { requestId: generateMessageId() });
        return;
      }

      setTransportState(next.kind === "idle" ? IDLE_TRANSPORT_STATE : next);

      if (next.kind === "empty") {
        stopDurationTracking();
        isRecordingRef.current = false;
        setIsRecording(false);
        return;
      }

      if (next.kind === "failed") {
        stopDurationTracking();
        isRecordingRef.current = false;
        setIsRecording(false);
        const failure = new Error(next.reason);
        // A capture failure is reported where the microphone stops. A failed transcription keeps
        // its audio and `status` explains it, so it is not an `onError`.
        if (next.cause === "transcription") {
          console.error("[useDictation] Failed to transcribe dictation", failure);
          hasNonIdleStateRef.current = true;
          setError(failure.message);
        }
        onPermanentFailureRef.current?.(failure, { requestId: generateMessageId() });
      }
    };

    const currentTransportState = transport.getState();
    setTransportState(
      currentTransportState.kind === "idle" ? IDLE_TRANSPORT_STATE : currentTransportState,
    );
    const unsubscribeTransport = transport.subscribe(handleTransportState);

    const unsubscribePartial = transport.subscribePartial((text) => {
      setPartialTranscript(text);
      onPartialTranscriptRef.current?.(text, { requestId: generateMessageId() });
    });

    return () => {
      unsubscribeRecording();
      unsubscribeTransport();
      unsubscribePartial();
      muteControllerRef.current?.release();
      transport.dispose();
      recording.stopAndDiscard();
    };
  }, [stopDurationTracking]);

  const muteAudioWhileDictatingRef = useRef(muteAudioWhileDictating);
  muteAudioWhileDictatingRef.current = muteAudioWhileDictating;

  const muteControllerRef = useRef<ReturnType<typeof createDictationMuteController> | null>(null);
  if (!muteControllerRef.current) {
    muteControllerRef.current = createDictationMuteController({
      outputMute,
      isEnabled: () => muteAudioWhileDictatingRef.current,
    });
  }

  const handleCaptureFailure = useCallback(
    (failure: unknown) => {
      const normalized = toError(failure);
      stopDurationTracking();
      isRecordingRef.current = false;
      setIsRecording(false);
      confirmGateRef.current = { busy: false };
      setIsConfirmingAudioStop(false);

      failDictationCapture(recordingRef.current!, transportRef.current!, normalized.message);
      reportError(normalized, "Dictation capture failed");
    },
    [reportError, stopDurationTracking],
  );

  const audio = useDictationAudioSource(
    {
      onPcmSegment: (pcm16) => {
        recordingRef.current?.append(pcm16);
      },
      onPausedChange: (paused) => {
        if (paused) {
          recordingRef.current?.pause();
        } else {
          recordingRef.current?.resume();
        }
      },
      onError: (err) => {
        onErrorRef.current?.(err);
      },
      onInterruption: () => {
        muteControllerRef.current!.handleInterruption(() => {
          startGuardRef.current.cancel();
          attemptGuardRef.current.cancel();
          handleCaptureFailure(new Error(INTERRUPTION_REASON));
        });
      },
    },
    createAudioSource,
  );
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
    const recording = recordingRef.current!;
    const transport = transportRef.current!;
    const currentTransportKind = transport.getState().kind;
    if (
      recording.getPhase() !== "idle" ||
      recording.hasBufferedAudio() ||
      currentTransportKind === "empty" ||
      currentTransportKind === "failed" ||
      actionGateRef.current.starting ||
      confirmGateRef.current.busy ||
      actionGateRef.current.cancelling
    ) {
      return;
    }
    if (isRecordingRef.current || isProcessingNow()) {
      return;
    }
    const startAllowed = canStart ? canStart() : true;
    if (!startAllowed) {
      return;
    }

    actionGateRef.current.starting = true;
    hasNonIdleStateRef.current = true;
    const startId = startGuardRef.current.next();
    setError(null);
    setStartError(null);
    setPartialTranscript("");
    setDuration(0);

    // Start local recording before opening capture so early PCM frames are never dropped.
    recording.start();

    try {
      await startAudio();
      if (!startGuardRef.current.isCurrent(startId)) {
        await stopAudio({ discard: true }).catch(() => undefined);
        return;
      }
      isRecordingRef.current = true;
      setIsRecording(true);
      if (enableDuration) {
        startDurationTracking();
      }
      // Fire-and-forget: transport runs independently and can never stop or discard recording.
      transport.attach(recording.asReader());
    } catch (err) {
      if (!startGuardRef.current.isCurrent(startId)) {
        return;
      }
      recording.stopAndDiscard();
      await stopAudio({ discard: true }).catch(() => undefined);
      if (!startGuardRef.current.isCurrent(startId)) {
        return;
      }
      stopDurationTracking();
      isRecordingRef.current = false;
      setIsRecording(false);
      if (err instanceof AttemptCancelledError) {
        return;
      }
      console.error("[useDictation] Failed to start dictation capture", err);
      setStartError(err instanceof AudioCaptureStartError ? err.reason : "startFailed");
    } finally {
      actionGateRef.current.starting = false;
    }
  }, [
    canStart,
    enableDuration,
    isProcessingNow,
    startAudio,
    startDurationTracking,
    stopAudio,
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
      !isRecordingRef.current &&
      !isProcessingNow() &&
      recording.getPhase() === "idle" &&
      transport.getState().kind === "idle"
    ) {
      return;
    }
    actionGateRef.current.cancelling = true;
    stopDurationTracking();
    setDuration(0);
    setError(null);
    setPartialTranscript("");

    try {
      recording.stopAndDiscard();
      transport.cancel();
      await stopAudio({ discard: true });
    } catch (err) {
      reportError(err, "Failed to cancel dictation");
    } finally {
      isRecordingRef.current = false;
      setIsRecording(false);
      confirmGateRef.current = { busy: false };
      setIsConfirmingAudioStop(false);
      actionGateRef.current.cancelling = false;
    }
  }, [isProcessingNow, reportError, stopAudio, stopDurationTracking]);

  const confirmDictation = useCallback(async () => {
    const gate = confirmGateRef.current;
    if (gate.busy) {
      return;
    }
    if (!isRecordingRef.current || isProcessingNow()) {
      return;
    }
    const confirmAllowed = canConfirm ? canConfirm() : true;
    if (!confirmAllowed) {
      return;
    }

    gate.busy = true;
    setError(null);
    stopDurationTracking();
    setIsConfirmingAudioStop(true);

    const attemptId = attemptGuardRef.current.next();

    try {
      await stopAudio();
      if (!attemptGuardRef.current.isCurrent(attemptId)) {
        return;
      }
      isRecordingRef.current = false;
      setIsRecording(false);
      const recording = recordingRef.current!;
      const transport = transportRef.current!;
      recording.stopAndSeal();
      transport.requestFinalizeWithFreshRetryBudget();
    } catch (err) {
      if (!attemptGuardRef.current.isCurrent(attemptId)) {
        return;
      }
      handleCaptureFailure(err);
    } finally {
      gate.busy = false;
      if (confirmGateRef.current === gate) {
        setIsConfirmingAudioStop(false);
      }
    }
  }, [canConfirm, handleCaptureFailure, isProcessingNow, stopAudio, stopDurationTracking]);

  const retryFailedDictation = useCallback(async () => {
    const recording = recordingRef.current!;
    const transport = transportRef.current!;
    if (isRecordingRef.current || isProcessingNow() || !recording.hasBufferedAudio()) {
      return;
    }
    setError(null);
    transport.requestFinalizeWithFreshRetryBudget();
  }, [isProcessingNow]);

  const discardFailedDictation = useCallback(() => {
    attemptGuardRef.current.cancel();
    stopDurationTracking();
    recordingRef.current?.discard();
    transportRef.current?.cancel();
    confirmGateRef.current = { busy: false };
    setIsConfirmingAudioStop(false);
    setDuration(0);
    setError(null);
    setPartialTranscript("");
  }, [stopDurationTracking]);

  const reset = useCallback(() => {
    stopDurationTracking();
    confirmGateRef.current = { busy: false };
    recordingRef.current?.stopAndDiscard();
    transportRef.current?.cancel();
    // Skip state updates when dictation is already idle: `abandon` runs from a layout-effect
    // cleanup on every target switch, and no-op `setState` calls in commit still enqueue SyncLane
    // updates on the composer fiber.
    if (!hasNonIdleStateRef.current && !isRecordingRef.current) {
      return;
    }
    hasNonIdleStateRef.current = false;
    isRecordingRef.current = false;
    setIsRecording(false);
    setIsConfirmingAudioStop(false);
    setDuration(0);
    setError(null);
    setStartError(null);
    setPartialTranscript("");
  }, [stopDurationTracking]);

  // A transcript belongs to the conversation it was spoken to, so a target change drops the
  // recording, any upload in flight and whatever it had to say.
  const abandon = useCallback(() => {
    const wasActive = isRecordingRef.current || actionGateRef.current.starting;
    startGuardRef.current.cancel();
    attemptGuardRef.current.cancel();
    confirmGateRef.current = { busy: false };
    recordingRef.current?.stopAndDiscard();
    transportRef.current?.cancel();
    if (wasActive) {
      void audioStopRef.current({ discard: true }).catch(() => undefined);
    }
    muteControllerRef.current?.release();
    reset();
  }, [reset]);

  useLayoutEffect(() => abandon, [abandon, targetKey]);

  const isProcessing =
    isConfirmingAudioStop ||
    (!isRecording &&
      recordingPhase === "stopped" &&
      isTransportProcessingWhenStopped(transportState.kind));

  const isPaused = audio.isPaused;
  const status = useMemo(
    () =>
      deriveDictationStatus({
        isRecording,
        isConfirmingAudioStop,
        isPaused,
        recordingPhase,
        transportState,
      }),
    [isRecording, isConfirmingAudioStop, isPaused, recordingPhase, transportState],
  );

  return {
    isRecording,
    isRecordingActive,
    isProcessing,
    isProcessingActive: isProcessingNow,
    recordingPhase,
    transportState,
    hasBufferedAudio,
    partialTranscript,
    volume: audio.volume,
    duration,
    error,
    startError,
    clearStartError,
    status,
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
