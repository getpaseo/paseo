import { describe, expect, test } from "vitest";
import {
  DEFAULT_NORMALIZATION_MAX_GAIN,
  DEFAULT_NORMALIZATION_TARGET_PEAK,
  DEFAULT_SILENCE_PEAK_THRESHOLD,
  computePeakGain,
  normalizePcm16lePeakGain,
  pcm16lePeakAbs,
} from "./audio.js";

function makePcm16(samples: number[]): Buffer {
  const int16 = Int16Array.from(samples);
  return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

function readPcm16(buffer: Buffer): number[] {
  const int16 = new Int16Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 2);
  return Array.from(int16);
}

describe("peak-gain normalization", () => {
  test("matches Sherpa defaults", () => {
    expect(DEFAULT_NORMALIZATION_TARGET_PEAK).toBe(0.6);
    expect(DEFAULT_NORMALIZATION_MAX_GAIN).toBe(50);
    expect(DEFAULT_SILENCE_PEAK_THRESHOLD).toBe(300);
  });

  test("boosts quiet speech toward target peak without clipping", () => {
    const quiet = makePcm16([0, 600, -300, 150]);
    const normalized = normalizePcm16lePeakGain(quiet);
    const samples = readPcm16(normalized);
    const expectedPeak = Math.round(DEFAULT_NORMALIZATION_TARGET_PEAK * 32768);

    expect(pcm16lePeakAbs(normalized)).toBeGreaterThanOrEqual(expectedPeak - 1);
    expect(pcm16lePeakAbs(normalized)).toBeLessThanOrEqual(expectedPeak + 1);
    expect(samples[0]).toBe(0);
    expect(samples[2]).toBeLessThan(0);
  });

  test("caps gain at maxGain for very quiet above-floor speech", () => {
    const veryQuiet = makePcm16([350, -350]);
    const gain = computePeakGain(veryQuiet);
    expect(gain).toBe(DEFAULT_NORMALIZATION_MAX_GAIN);

    const normalized = normalizePcm16lePeakGain(veryQuiet);
    expect(readPcm16(normalized)).toEqual([
      350 * DEFAULT_NORMALIZATION_MAX_GAIN,
      -350 * DEFAULT_NORMALIZATION_MAX_GAIN,
    ]);
  });

  test("leaves silence and below-threshold background noise untouched", () => {
    const silence = makePcm16([0, 0, 0, 0]);
    expect(normalizePcm16lePeakGain(silence)).toBe(silence);

    const quietNoise = makePcm16([1, 2, -50, 299]);
    expect(computePeakGain(quietNoise)).toBe(1);
    expect(normalizePcm16lePeakGain(quietNoise)).toBe(quietNoise);
  });

  test("leaves audio already at or above target peak untouched", () => {
    const loud = makePcm16([20000, -25000, 1000]);
    expect(computePeakGain(loud)).toBe(1);
    expect(normalizePcm16lePeakGain(loud)).toBe(loud);
  });

  test("returns empty buffer unchanged and rejects odd byte lengths", () => {
    const empty = Buffer.alloc(0);
    expect(normalizePcm16lePeakGain(empty)).toBe(empty);
    expect(() => normalizePcm16lePeakGain(Buffer.from([1, 2, 3]))).toThrow(/even/i);
  });
});
