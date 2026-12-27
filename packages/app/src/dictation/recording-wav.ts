const WAV_HEADER_BYTES = 44;
const DEFAULT_WAV_SAMPLE_RATE = 16000;

function parsePcmSampleRate(format: string | undefined): number {
  if (!format) {
    return DEFAULT_WAV_SAMPLE_RATE;
  }
  const match = /(?:^|;)\s*rate=(\d+)\b/i.exec(format);
  if (!match) {
    return DEFAULT_WAV_SAMPLE_RATE;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WAV_SAMPLE_RATE;
}

function buildPcm16WavHeader(dataBytes: number, sampleRate: number): Uint8Array {
  const header = new Uint8Array(WAV_HEADER_BYTES);
  const view = new DataView(header.buffer);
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
  return header;
}

/**
 * Returns `[header, ...chunks]` for a mono PCM16 WAV file without copying the PCM chunks.
 * Pass to `saveLocalFile` so Web/Electron can assemble a zero-copy `Blob`.
 */
export function buildDictationRecordingWavParts(
  chunks: readonly Uint8Array[],
  format?: string,
): readonly Uint8Array[] {
  let dataBytes = 0;
  for (const chunk of chunks) {
    dataBytes += chunk.byteLength;
  }
  return [buildPcm16WavHeader(dataBytes, parsePcmSampleRate(format)), ...chunks];
}

export function dictationRecordingFileName(now: Date = new Date()): string {
  const pad = (value: number) => value.toString().padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `dictation-${date}-${time}.wav`;
}
