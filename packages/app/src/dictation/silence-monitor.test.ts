import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import {
  SILENCE_HOLD_MS,
  SilenceMonitor,
  pcm16PeakFromBase64,
  type SilenceClock,
} from "./silence-monitor";

class ManualClock implements SilenceClock {
  private now = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();

  setTimeout(callback: () => void, delayMs: number): number {
    const handle = this.nextHandle++;
    this.timers.set(handle, { at: this.now + delayMs, callback });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    this.now += ms;
    for (const [handle, timer] of this.timers) {
      if (timer.at <= this.now) {
        this.timers.delete(handle);
        timer.callback();
      }
    }
  }

  pendingCount(): number {
    return this.timers.size;
  }
}

function pcm16Base64(samples: number[]): string {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => bytes.writeInt16LE(sample, index * 2));
  return bytes.toString("base64");
}

function createMonitor() {
  const clock = new ManualClock();
  const changes: boolean[] = [];
  const monitor = new SilenceMonitor({ clock, onChange: (next) => changes.push(next) });
  return { clock, changes, monitor };
}

describe("pcm16PeakFromBase64", () => {
  it("returns the largest absolute sample", () => {
    expect(pcm16PeakFromBase64(pcm16Base64([0, 120, -4500, 3000]))).toBe(4500);
    expect(pcm16PeakFromBase64("")).toBe(0);
  });
});

describe("SilenceMonitor", () => {
  it("reports silence until audible audio arrives, and again after a pause", () => {
    const { clock, changes, monitor } = createMonitor();
    expect(monitor.isHearingSilence()).toBe(true);

    monitor.observePcmSegment(pcm16Base64([0, 20, -30]));
    expect(monitor.isHearingSilence()).toBe(true);

    monitor.observePcmSegment(pcm16Base64([0, 6000, -7000]));
    expect(monitor.isHearingSilence()).toBe(false);

    clock.advance(SILENCE_HOLD_MS - 100);
    monitor.observePcmSegment(pcm16Base64([5000]));
    clock.advance(SILENCE_HOLD_MS - 100);
    expect(monitor.isHearingSilence()).toBe(false);

    clock.advance(200);
    expect(monitor.isHearingSilence()).toBe(true);
    expect(changes).toEqual([false, true]);
  });

  it("notifies only on transitions, not for every audible chunk", () => {
    const { changes, monitor } = createMonitor();
    monitor.observePcmSegment(pcm16Base64([4000]));
    monitor.observePcmSegment(pcm16Base64([4000]));
    monitor.observePcmSegment(pcm16Base64([4000]));
    expect(changes).toEqual([false]);
  });

  it("returns to silence on reset and drops its pending timer", () => {
    const { clock, changes, monitor } = createMonitor();
    monitor.observePcmSegment(pcm16Base64([4000]));
    monitor.reset();
    expect(monitor.isHearingSilence()).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    clock.advance(SILENCE_HOLD_MS * 2);
    expect(changes).toEqual([false, true]);
  });

  it("stops its timer on dispose", () => {
    const { clock, changes, monitor } = createMonitor();
    monitor.observePcmSegment(pcm16Base64([4000]));
    monitor.dispose();
    expect(clock.pendingCount()).toBe(0);
    clock.advance(SILENCE_HOLD_MS * 2);
    expect(changes).toEqual([false]);
  });
});
