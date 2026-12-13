import type { ProviderUpdateResult } from "@getpaseo/plugin/server/provider";
import type {
  ProviderInstallationUpdate,
  ProviderInstallationUpdateOperation,
  ProviderInstallationUpdateOutput,
  ProviderInstallationUpdateProgress,
} from "@getpaseo/protocol/messages";
import { describe, expect, test } from "vitest";
import { ProviderUpdateOperation } from "./provider-update-operation.js";

/** Exact pre-optimization `Array.prototype.shift()` implementation for equivalence tests. */
class BaselineProviderUpdateOperation {
  private state: ProviderInstallationUpdateOperation;
  private readonly output: ProviderInstallationUpdateOutput[] = [];
  private outputLength = 0;
  private truncated = false;

  constructor(
    private readonly options: {
      id: string;
      provider: string;
      startedAt: string;
      outputLimit: number;
      publish(progress: ProviderInstallationUpdateProgress): void;
    },
  ) {
    this.state = { status: "running", id: options.id, startedAt: options.startedAt };
    this.publish([]);
  }

  get running(): boolean {
    return this.state.status === "running";
  }

  append(entry: ProviderInstallationUpdateOutput): void {
    if (!this.running) return;
    const limit = this.options.outputLimit;
    const kept =
      entry.text.length > limit ? { type: entry.type, text: entry.text.slice(-limit) } : entry;
    if (kept !== entry) this.truncated = true;
    this.output.push(kept);
    this.outputLength += kept.text.length;
    while (this.outputLength > limit) {
      const dropped = this.output.shift()!;
      this.outputLength -= dropped.text.length;
      this.truncated = true;
    }
    this.publish([kept]);
  }

  settle(result: ProviderUpdateResult, finishedAt: string): void {
    if (!this.running) return;
    const { id, startedAt } = this.state;
    this.state =
      result.status === "succeeded"
        ? {
            status: "succeeded",
            id,
            startedAt,
            finishedAt,
            ...(result.message === undefined ? {} : { message: result.message }),
          }
        : { status: "failed", id, startedAt, finishedAt, message: result.message };
    this.publish([]);
  }

  snapshot(): ProviderInstallationUpdate {
    return {
      operation: this.state,
      output: [...this.output],
      ...(this.truncated ? { truncated: true } : {}),
    };
  }

  private publish(output: ProviderInstallationUpdateOutput[]): void {
    this.options.publish({ provider: this.options.provider, operation: this.state, output });
  }
}

describe("ProviderUpdateOperation", () => {
  test("publishes lifecycle transitions and ignores updates after settling", () => {
    const events: ProviderInstallationUpdateProgress[] = [];
    const op = new ProviderUpdateOperation({
      id: "op-1",
      provider: "claude",
      startedAt: "2026-01-01T00:00:00.000Z",
      outputLimit: 64,
      publish: (progress) => events.push(progress),
    });

    expect(op.running).toBe(true);
    expect(events).toEqual([
      {
        provider: "claude",
        operation: { status: "running", id: "op-1", startedAt: "2026-01-01T00:00:00.000Z" },
        output: [],
      },
    ]);

    op.append({ type: "stdout", text: "downloading\n" });
    op.append({ type: "stderr", text: "warning\n" });

    const snapBefore = op.snapshot();
    expect(snapBefore).toEqual({
      operation: { status: "running", id: "op-1", startedAt: "2026-01-01T00:00:00.000Z" },
      output: [
        { type: "stdout", text: "downloading\n" },
        { type: "stderr", text: "warning\n" },
      ],
    });
    expect(snapBefore.truncated).toBeUndefined();

    // Mutating returned snapshot output must not affect internal queue state.
    snapBefore.output.push({ type: "stdout", text: "mutated" });
    expect(op.snapshot().output).toHaveLength(2);

    op.settle({ status: "succeeded", message: "Updated to 2.0.0" }, "2026-01-01T00:00:05.000Z");
    expect(op.running).toBe(false);

    // Post-settle append and settle are ignored.
    op.append({ type: "stdout", text: "late output" });
    op.settle({ status: "failed", message: "ignored" }, "2026-01-01T00:00:06.000Z");

    expect(events).toHaveLength(4);
    expect(op.snapshot()).toEqual({
      operation: {
        status: "succeeded",
        id: "op-1",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
        message: "Updated to 2.0.0",
      },
      output: [
        { type: "stdout", text: "downloading\n" },
        { type: "stderr", text: "warning\n" },
      ],
    });
  });

  test("enforces rolling outputLimit by dropping oldest entries first", () => {
    const events: ProviderInstallationUpdateProgress[] = [];
    const op = new ProviderUpdateOperation({
      id: "op-2",
      provider: "codex",
      startedAt: "2026-01-01T00:00:00.000Z",
      outputLimit: 10,
      publish: (progress) => events.push(progress),
    });

    op.append({ type: "stdout", text: "aaaa" }); // 4
    op.append({ type: "stderr", text: "bbbb" }); // 8
    expect(op.snapshot().truncated).toBeUndefined();

    op.append({ type: "stdout", text: "cccc" }); // 12 -> drop "aaaa" -> 8
    expect(op.snapshot()).toEqual({
      operation: { status: "running", id: "op-2", startedAt: "2026-01-01T00:00:00.000Z" },
      output: [
        { type: "stderr", text: "bbbb" },
        { type: "stdout", text: "cccc" },
      ],
      truncated: true,
    });

    op.append({ type: "stderr", text: "ddddddd" }); // 15 -> drop "bbbb", "cccc" -> 7
    expect(op.snapshot().output).toEqual([{ type: "stderr", text: "ddddddd" }]);
    expect(events.at(-1)?.output).toEqual([{ type: "stderr", text: "ddddddd" }]);
  });

  test("slices single oversized chunks to trailing outputLimit characters", () => {
    const events: ProviderInstallationUpdateProgress[] = [];
    const op = new ProviderUpdateOperation({
      id: "op-3",
      provider: "gemini",
      startedAt: "2026-01-01T00:00:00.000Z",
      outputLimit: 8,
      publish: (progress) => events.push(progress),
    });

    op.append({ type: "stdout", text: "prev" });
    op.append({ type: "stderr", text: "0123456789abcdef" });

    expect(events.at(-1)?.output).toEqual([{ type: "stderr", text: "89abcdef" }]);
    expect(op.snapshot()).toEqual({
      operation: { status: "running", id: "op-3", startedAt: "2026-01-01T00:00:00.000Z" },
      output: [{ type: "stderr", text: "89abcdef" }],
      truncated: true,
    });

    // Subsequent small chunk evicts the oversized chunk cleanly.
    op.append({ type: "stdout", text: "xy" });
    expect(op.snapshot().output).toEqual([{ type: "stdout", text: "xy" }]);
  });

  test("handles compaction boundaries and queue reset accurately", () => {
    // Limit holds 100 1-char entries; streaming 500 entries crosses:
    // - outputHead < 64 (no compaction)
    // - outputHead === 64 with outputHead * 2 < output.length (64*2=128 < 164, no compaction yet)
    // - outputHead === 100 with outputHead * 2 >= output.length (100*2=200 >= 200, triggers compaction)
    // - multiple compaction cycles
    const op = new ProviderUpdateOperation({
      id: "op-4",
      provider: "claude",
      startedAt: "2026-01-01T00:00:00.000Z",
      outputLimit: 100,
      publish: () => {},
    });

    for (let i = 0; i < 500; i += 1) {
      const entry: ProviderInstallationUpdateOutput = {
        type: i % 2 === 0 ? "stdout" : "stderr",
        text: String(i % 10),
      };
      op.append(entry);

      if (i === 99) {
        expect(op.snapshot().truncated).toBeUndefined();
        expect(op.snapshot().output).toHaveLength(100);
      } else if (i === 163 || i === 199 || i === 200 || i === 350 || i === 499) {
        const snap = op.snapshot();
        expect(snap.truncated).toBe(true);
        expect(snap.output).toHaveLength(100);
        const start = i - 99;
        for (let j = 0; j < 100; j += 1) {
          const idx = start + j;
          expect(snap.output[j]).toEqual({
            type: idx % 2 === 0 ? "stdout" : "stderr",
            text: String(idx % 10),
          });
        }
      }
    }

    // Small window where outputHead === 64 immediately satisfies outputHead * 2 >= output.length.
    const smallWindow = new ProviderUpdateOperation({
      id: "op-5",
      provider: "claude",
      startedAt: "2026-01-01T00:00:00.000Z",
      outputLimit: 10,
      publish: () => {},
    });
    for (let i = 0; i < 200; i += 1) {
      smallWindow.append({ type: "stdout", text: `${i % 10}` });
    }
    expect(
      smallWindow
        .snapshot()
        .output.map((e) => e.text)
        .join(""),
    ).toBe("0123456789");

    // Queue reset when emptied (outputLimit === 0 drops non-empty entries).
    const zeroLimit = new ProviderUpdateOperation({
      id: "op-6",
      provider: "claude",
      startedAt: "2026-01-01T00:00:00.000Z",
      outputLimit: 0,
      publish: () => {},
    });
    zeroLimit.append({ type: "stdout", text: "abc" });
    expect(zeroLimit.snapshot().output).toEqual([]);
    expect(zeroLimit.snapshot().truncated).toBe(true);
    zeroLimit.append({ type: "stdout", text: "" });
    expect(zeroLimit.snapshot().output).toEqual([{ type: "stdout", text: "" }]);
  });

  test("matches baseline shift() implementation identically across mixed workloads", () => {
    const limits = [0, 1, 16, 64, 256];

    for (const outputLimit of limits) {
      const baseEvents: ProviderInstallationUpdateProgress[] = [];
      const optEvents: ProviderInstallationUpdateProgress[] = [];

      const base = new BaselineProviderUpdateOperation({
        id: `op-${outputLimit}`,
        provider: "claude",
        startedAt: "2026-01-01T00:00:00.000Z",
        outputLimit,
        publish: (p) => baseEvents.push(p),
      });
      const opt = new ProviderUpdateOperation({
        id: `op-${outputLimit}`,
        provider: "claude",
        startedAt: "2026-01-01T00:00:00.000Z",
        outputLimit,
        publish: (p) => optEvents.push(p),
      });

      // Deterministic mixed chunk lengths: empty, tiny, medium, and oversized.
      let seed = 0x1234_5678 ^ outputLimit;
      const nextRand = (): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed;
      };

      for (let i = 0; i < 400; i += 1) {
        const r = nextRand();
        const mode = r % 10;
        let len: number;
        if (mode === 0) {
          len = 0;
        } else if (mode === 9) {
          len = outputLimit + 1 + (r % 25);
        } else {
          len = 1 + (r % Math.max(1, Math.min(32, outputLimit + 4)));
        }
        const char = String.fromCharCode(97 + (i % 26));
        const entry: ProviderInstallationUpdateOutput = {
          type: (r & 1) === 0 ? "stdout" : "stderr",
          text: char.repeat(len),
        };

        base.append(entry);
        opt.append(entry);

        if (i % 13 === 0 || i === 399) {
          expect(opt.snapshot()).toEqual(base.snapshot());
        }
      }

      base.settle({ status: "failed", message: "exit 1" }, "2026-01-01T00:01:00.000Z");
      opt.settle({ status: "failed", message: "exit 1" }, "2026-01-01T00:01:00.000Z");

      // Post-settle append must be ignored identically.
      base.append({ type: "stdout", text: "after" });
      opt.append({ type: "stdout", text: "after" });

      expect(opt.snapshot()).toEqual(base.snapshot());
      expect(optEvents).toEqual(baseEvents);
    }
  });
});
