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

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
// Multiple of 3 so intermediate slices emit zero padding and avoid call-stack limits on large chunks.
const BASE64_SLICE_BYTES = 12_288;

function encodeBytesToBase64(bytes: Uint8Array): string {
  const length = bytes.length;
  if (length === 0) {
    return "";
  }

  const parts: string[] = [];
  for (let start = 0; start < length; start += BASE64_SLICE_BYTES) {
    const end = Math.min(start + BASE64_SLICE_BYTES, length);
    let chunk = "";
    let index = start;

    for (; index + 2 < end; index += 3) {
      const triple = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
      chunk +=
        BASE64_ALPHABET[(triple >>> 18) & 63] +
        BASE64_ALPHABET[(triple >>> 12) & 63] +
        BASE64_ALPHABET[(triple >>> 6) & 63] +
        BASE64_ALPHABET[triple & 63];
    }

    const remaining = end - index;
    if (remaining === 1) {
      const byte0 = bytes[index];
      chunk += `${BASE64_ALPHABET[(byte0 >>> 2) & 63]}${BASE64_ALPHABET[(byte0 & 3) << 4]}==`;
    } else if (remaining === 2) {
      const byte0 = bytes[index];
      const byte1 = bytes[index + 1];
      chunk +=
        BASE64_ALPHABET[(byte0 >>> 2) & 63] +
        BASE64_ALPHABET[((byte0 & 3) << 4) | (byte1 >>> 4)] +
        BASE64_ALPHABET[(byte1 & 15) << 2] +
        "=";
    }

    parts.push(chunk);
  }

  return parts.length === 1 ? parts[0] : parts.join("");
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
    return encodeBytesToBase64(this.chunks[seq]);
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

  append(chunk: Uint8Array): boolean {
    if (this.phase !== "recording" || chunk.byteLength === 0) {
      return false;
    }
    this.chunks.push(chunk);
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
