import { Buffer } from "buffer";

export const DEFAULT_PCM_DICTATION_FORMAT = "audio/pcm;rate=16000;bits=16";

export type RecordingPhase = "idle" | "recording" | "paused" | "stopped";

export interface AudioBufferReader {
  readonly format: string;
  getChunkCount(): number;
  getChunkBase64(seq: number): string | null;
  isSealed(): boolean;
  subscribe(listener: () => void): () => void;
}

export interface LocalAudioRecordingOptions {
  format?: string;
}

export class LocalAudioRecording {
  readonly format: string;
  private phase: RecordingPhase = "idle";
  private chunks: Uint8Array[] = [];
  private totalByteLength = 0;
  private readonly listeners = new Set<() => void>();

  constructor(options: LocalAudioRecordingOptions = {}) {
    this.format = options.format ?? DEFAULT_PCM_DICTATION_FORMAT;
  }

  getPhase(): RecordingPhase {
    return this.phase;
  }

  isSealed(): boolean {
    return this.phase === "stopped";
  }

  hasBufferedAudio(): boolean {
    return this.chunks.length > 0;
  }

  getChunkCount(): number {
    return this.chunks.length;
  }

  /**
   * Returns borrowed read-only views of the stored PCM16 chunks in capture order
   * for zero-copy export (e.g. building a WAV Blob). Callers must not mutate the bytes.
   */
  getChunks(): readonly Uint8Array[] {
    return this.chunks.slice();
  }

  getTotalByteLength(): number {
    return this.totalByteLength;
  }

  getChunkBase64(seq: number): string | null {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.chunks.length) {
      return null;
    }
    const bytes = this.chunks[seq];
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  asReader(): AudioBufferReader {
    return Object.freeze({
      format: this.format,
      getChunkCount: () => this.getChunkCount(),
      getChunkBase64: (seq: number) => this.getChunkBase64(seq),
      isSealed: () => this.isSealed(),
      subscribe: (listener: () => void) => this.subscribe(listener),
    });
  }

  start(): void {
    if (this.phase !== "idle" || this.chunks.length > 0) {
      throw new Error(
        `Cannot start local audio recording in phase "${this.phase}" with ${this.chunks.length} buffered chunks`,
      );
    }
    this.phase = "recording";
    this.notify();
  }

  /** Copies incoming PCM16 bytes so capture sources can safely reuse Uint8Array or Buffer scratch buffers. */
  append(chunk: Uint8Array): boolean {
    if (this.phase !== "recording" || chunk.byteLength === 0) {
      return false;
    }
    this.chunks.push(new Uint8Array(chunk));
    this.totalByteLength += chunk.byteLength;
    this.notify();
    return true;
  }

  pause(): void {
    if (this.phase !== "recording") {
      return;
    }
    this.phase = "paused";
    this.notify();
  }

  resume(): void {
    if (this.phase !== "paused") {
      return;
    }
    this.phase = "recording";
    this.notify();
  }

  stopAndSeal(): void {
    if (this.phase !== "recording" && this.phase !== "paused") {
      return;
    }
    this.phase = "stopped";
    this.notify();
  }

  stopAndDiscard(): void {
    this.clearToIdle();
  }

  discard(): void {
    this.clearToIdle();
  }

  private clearToIdle(): void {
    const changed = this.phase !== "idle" || this.chunks.length > 0;
    this.phase = "idle";
    this.chunks = [];
    this.totalByteLength = 0;
    if (changed) {
      this.notify();
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
