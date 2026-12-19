import { Buffer } from "buffer";

const WAV_HEADER_BYTES = 44;

/**
 * Builds a mono PCM16 WAV file from the base64 PCM segments a dictation recorded, so a failed
 * recording can be saved and transcribed elsewhere.
 */
export function buildDictationRecordingWav(
  segments: readonly string[],
  sampleRate = 16000,
): Uint8Array {
  const chunks = segments.map((segment) => Buffer.from(segment, "base64"));
  const dataBytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const wav = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  let offset = WAV_HEADER_BYTES;
  for (const chunk of chunks) {
    wav.set(chunk, offset);
    offset += chunk.length;
  }
  return wav;
}

export function dictationRecordingFileName(now: Date = new Date()): string {
  const pad = (value: number) => value.toString().padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `dictation-${date}-${time}.wav`;
}
