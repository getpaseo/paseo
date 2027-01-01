import { AudioCaptureStartError, type AudioCaptureStartFailure } from "@/audio";
import { generateMessageId } from "@/types/stream";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import type { LocalFilePayload } from "@/utils/save-local-file";
import { failDictationCapture } from "./capture-recovery";
import {
  createDaemonDictationTransportClient,
  type DaemonDictationClientSource,
} from "./daemon-transport-client";
import { LocalAudioRecording } from "./local-audio-recording";
import type { DictationMicrophone, MicrophoneHolder } from "./microphone";
import { buildDictationRecordingWavParts, dictationRecordingFileName } from "./recording-wav";
import {
  DictationTranscriptionTransport,
  type TransportEmptyReason,
  type TransportState,
} from "./transcription-transport";

const DURATION_TICK_MS = 1000;
const INTERRUPTION_REASON = "Dictation was interrupted by another audio source.";

export type DictationStatus =
  | { kind: "idle" }
  | { kind: "recording" }
  | { kind: "paused" }
  | { kind: "uploading" }
  | { kind: "failed" }
  // Finished without text; captured audio remains available for retry.
  | { kind: "empty" };

/** What a dictation has to tell the user. Reported once, when it happens. */
export type DictationNotice =
  // `reason` is null when the failure came without an explanation.
  | { kind: "failed"; reason: string | null }
  | { kind: "empty"; reason: TransportEmptyReason }
  // The microphone stopped early. Audio captured before that is kept for retry.
  | { kind: "interrupted" }
  // Saving the buffered recording to a local WAV file failed; the recording stays intact.
  | { kind: "save_failed"; reason: string | null }
  // Another target is recording, so this one could not start.
  | { kind: "microphone_busy" }
  // Meant to be sent, but its composer left the screen before the transcript arrived.
  | { kind: "saved_to_draft" }
  // The chosen microphone disconnected mid-recording and dictation fell back to the phone mic.
  | { kind: "input_fallback_disconnected" }
  // Connecting to the chosen headset failed; dictation stayed on the phone mic.
  | { kind: "input_fallback_connect_failed"; deviceName: string | null };

/** What the UI shows of a dictation. */
export interface DictationSnapshot {
  readonly status: DictationStatus;
  readonly canSaveRecording: boolean;
  readonly duration: number;
  readonly volume: number;
}

export const IDLE_DICTATION: DictationSnapshot = {
  status: { kind: "idle" },
  canSaveRecording: false,
  duration: 0,
  volume: 0,
};

const RECORDING: DictationStatus = { kind: "recording" };
const PAUSED: DictationStatus = { kind: "paused" };
const UPLOADING: DictationStatus = { kind: "uploading" };
const FAILED: DictationStatus = { kind: "failed" };
const EMPTY: DictationStatus = { kind: "empty" };

export function awaitsDictationDecision(status: DictationStatus): boolean {
  return status.kind === "failed" || status.kind === "empty";
}

export interface DictationSessionDeps {
  targetKey: string;
  muteOutput: boolean;
  inputDeviceId?: string | null;
  microphone: DictationMicrophone;
  /** Calls `listener` with the host's current client right away, then on every change. */
  subscribeClient: (listener: (client: DaemonDictationClientSource | null) => void) => () => void;
  saveLocalFile: (file: LocalFilePayload) => Promise<unknown>;
  onChange: (session: DictationSnapshot) => void;
  onNotice: (notice: DictationNotice) => void;
  /** `sendTo` is what `confirm` was given, or null when the transcript is only to be inserted. */
  onTranscript: (text: string, options: { sendTo: string | null }) => void;
  /** The session holds nothing anymore. Called once, before its transcript is delivered. */
  onEnded: () => void;
}

/**
 * `cancelling` keeps what is on screen until the microphone lets go, so the composer never offers
 * a new recording while the last one is still closing.
 */
type Phase = "starting" | "recording" | "stopping" | "cancelling" | "stopped" | "ended";

/** One recording for one target, from opening the microphone to its transcript. */
export class DictationSession {
  private readonly recording = new LocalAudioRecording();
  private readonly transport = new DictationTranscriptionTransport({
    client: null,
    createDictationId: generateMessageId,
  });
  private readonly holder: MicrophoneHolder;
  private readonly unsubscribeClient: () => void;
  private phase: Phase = "starting";
  private isPaused = false;
  private volume = 0;
  private duration = 0;
  private durationTimer: ReturnType<typeof setInterval> | null = null;
  private sendTo: string | null = null;

  constructor(private readonly deps: DictationSessionDeps) {
    this.holder = {
      targetKey: deps.targetKey,
      muteOutput: deps.muteOutput,
      inputDeviceId: deps.inputDeviceId,
      onPcmSegment: (pcm16) => {
        this.recording.append(pcm16);
      },
      onVolumeChange: (volume) => {
        this.volume = volume;
        this.publish();
      },
      onPausedChange: (isPaused) => {
        this.isPaused = isPaused;
        if (isPaused) {
          this.recording.pause();
        } else {
          this.recording.resume();
        }
        this.publish();
      },
      onInterruption: () => this.failCapture(new Error(INTERRUPTION_REASON)),
    };
    this.transport.subscribe((state) => this.handleTransportState(state));
    this.unsubscribeClient = deps.subscribeClient((client) =>
      this.transport.setClient(client && createDaemonDictationTransportClient(client)),
    );
  }

  /** Resolves with why the microphone could not be opened, or null. */
  async start(): Promise<AudioCaptureStartFailure | null> {
    // Record before opening capture so early PCM frames are never dropped.
    this.recording.start();
    try {
      await this.deps.microphone.start(this.holder);
    } catch (error) {
      if (this.phase !== "starting") {
        return null;
      }
      this.end();
      if (error instanceof AttemptCancelledError) {
        return null;
      }
      console.error("[dictation] Failed to start capture", error);
      return error instanceof AudioCaptureStartError ? error.reason : "startFailed";
    }
    if (this.phase !== "starting") {
      return null;
    }
    this.phase = "recording";
    this.durationTimer = setInterval(() => {
      this.duration += 1;
      this.publish();
    }, DURATION_TICK_MS);
    // The transport runs on its own and can never stop or discard the recording.
    this.transport.attach(this.recording.asReader());
    this.publish();
    return null;
  }

  /** Stops recording and transcribes it. `sendTo` is where to send the transcript, or null. */
  async confirm(options: { sendTo: string | null }): Promise<void> {
    if (this.phase !== "recording") {
      return;
    }
    this.phase = "stopping";
    this.sendTo = options.sendTo;
    this.stopTimer();
    this.publish();
    try {
      await this.deps.microphone.stop(this.holder);
    } catch (error) {
      this.failCapture(error);
      return;
    }
    if (!this.isIn("stopping")) {
      return;
    }
    this.phase = "stopped";
    this.recording.stopAndSeal();
    this.transport.requestFinalizeWithFreshRetryBudget();
    this.publish();
  }

  /** Drops the recording and any transcription in flight. */
  async cancel(): Promise<void> {
    if (this.phase === "cancelling" || this.phase === "ended") {
      return;
    }
    if (this.phase === "stopped") {
      this.end();
      return;
    }
    this.phase = "cancelling";
    this.stopTimer();
    this.recording.stopAndDiscard();
    this.transport.cancel();
    try {
      await this.deps.microphone.stop(this.holder, { discard: true });
    } catch (error) {
      console.error("[dictation] Failed to stop a cancelled capture", error);
    } finally {
      this.end();
    }
  }

  /** Transcribes the kept recording again. */
  retry(): void {
    if (awaitsDictationDecision(this.readStatus())) {
      this.transport.requestFinalizeWithFreshRetryBudget();
    }
  }

  /** Saves the kept recording as a WAV file without altering or discarding it. */
  async save(): Promise<void> {
    if (!this.canSaveRecording()) {
      return;
    }
    try {
      await this.deps.saveLocalFile({
        parts: buildDictationRecordingWavParts(this.recording.getChunks(), this.recording.format),
        fileName: dictationRecordingFileName(),
        mimeType: "audio/wav",
      });
    } catch (error) {
      console.error("[dictation] Failed to save the recording", error);
      const reason = error instanceof Error ? error.message : String(error);
      this.deps.onNotice({ kind: "save_failed", reason: reason.trim() || null });
    }
  }

  private handleTransportState(next: TransportState): void {
    if (next.kind === "completed") {
      const sendTo = this.sendTo;
      this.end();
      this.deps.onTranscript(next.text, { sendTo });
      return;
    }
    if (next.kind === "empty") {
      this.sendTo = null;
      // Without audio there is nothing to retry.
      if (next.reason === "no-audio") {
        this.end();
      }
      this.deps.onNotice(next);
    }
    if (next.kind === "failed") {
      this.sendTo = null;
      // `failCapture` reports the microphone's own failures.
      if (next.cause === "transcription") {
        console.error("[dictation] Failed to transcribe", next.reason);
        this.deps.onNotice({ kind: "failed", reason: next.reason });
      }
    }
    this.publish();
  }

  private failCapture(failure: unknown): void {
    if (!this.isIn("starting", "recording", "stopping")) {
      return;
    }
    console.error("[dictation] Capture failed", failure);
    this.phase = "stopped";
    this.stopTimer();
    failDictationCapture(
      this.recording,
      this.transport,
      failure instanceof Error ? failure.message : String(failure),
    );
    if (this.recording.hasBufferedAudio()) {
      this.publish();
    } else {
      this.end();
    }
    this.deps.onNotice({ kind: "interrupted" });
  }

  private end(): void {
    if (this.phase === "ended") {
      return;
    }
    this.phase = "ended";
    this.stopTimer();
    this.unsubscribeClient();
    this.transport.dispose();
    this.recording.discard();
    this.deps.onEnded();
  }

  private stopTimer(): void {
    if (this.durationTimer) {
      clearInterval(this.durationTimer);
      this.durationTimer = null;
    }
  }

  private publish(): void {
    if (this.isIn("cancelling", "ended")) {
      return;
    }
    this.deps.onChange({
      status: this.readStatus(),
      canSaveRecording: this.canSaveRecording(),
      duration: this.duration,
      volume: this.volume,
    });
  }

  /** A method, so the compiler does not carry a phase it narrowed across an `await`. */
  private isIn(...phases: Phase[]): boolean {
    return phases.includes(this.phase);
  }

  private readStatus(): DictationStatus {
    if (this.phase === "recording") {
      return this.isPaused ? PAUSED : RECORDING;
    }
    if (this.phase === "stopping") {
      return UPLOADING;
    }
    if (this.phase === "stopped") {
      const transportKind = this.transport.getState().kind;
      if (transportKind === "failed") return FAILED;
      if (transportKind === "empty") return EMPTY;
      return UPLOADING;
    }
    return IDLE_DICTATION.status;
  }

  private canSaveRecording(): boolean {
    if (this.phase !== "stopped" || !this.recording.hasBufferedAudio()) {
      return false;
    }
    // A host that is answering needs no fallback, so the happy path never flashes Save.
    return (
      awaitsDictationDecision(this.readStatus()) ||
      this.transport.getState().kind === "waiting_for_connection"
    );
  }
}
