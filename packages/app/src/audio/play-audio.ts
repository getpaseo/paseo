import { Buffer } from "buffer";
import { linkSignals } from "@/utils/link-signals";
import type { AudioEngine } from "./audio-engine-types";

/**
 * RPC-friendly file input. No browser Blob, URL, or platform knowledge is needed.
 * Playback stops when the owner's `lifetime` or the call's own signal aborts.
 */
export function createPlayAudio(engine: Pick<AudioEngine, "play">, lifetime: AbortSignal) {
  return async (
    source: { base64: string; mimeType: string },
    options?: { signal?: AbortSignal },
  ): Promise<void> => {
    if (lifetime.aborted || options?.signal?.aborted) throw new Error("Playback stopped");
    if (
      !source ||
      typeof source.base64 !== "string" ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(source.base64) ||
      source.base64.length % 4 !== 0 ||
      !source.base64.length
    ) {
      throw new Error("Audio must contain a non-empty base64-encoded file");
    }
    if (
      typeof source.mimeType !== "string" ||
      !/^audio\/[\w.+-]+(?:[ \t]*;[^\r\n]+)?$/i.test(source.mimeType)
    ) {
      throw new Error("Audio must have an audio MIME type, such as audio/wav");
    }
    const bytes = Uint8Array.from(Buffer.from(source.base64, "base64"));
    const [mediaType, ...parameters] = source.mimeType.split(";");
    const type = [mediaType.trim().toLowerCase(), ...parameters].join(";");
    if (mediaType.trim().toLowerCase() === "audio/pcm") {
      throw new Error("Pass an audio file, such as WAV or MP3; raw PCM is not supported");
    }
    const linked = linkSignals(lifetime, options?.signal);
    try {
      await engine.play(
        {
          type,
          size: bytes.byteLength,
          arrayBuffer: async () => bytes.buffer,
        },
        linked.signal,
      );
    } finally {
      linked.cleanup();
    }
  };
}
