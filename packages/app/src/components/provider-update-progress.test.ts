import { describe, expect, it } from "vitest";
import type {
  ProviderInstallationUpdate,
  ProviderInstallationUpdateOutput,
  ProviderInstallationUpdateProgress,
} from "@getpaseo/protocol/messages";
import { applyProviderUpdateProgress } from "./provider-update-progress";

const running = {
  status: "running",
  id: "update-1",
  startedAt: "2026-11-13T00:00:00.000Z",
} as const;

function progress(...texts: string[]): ProviderInstallationUpdateProgress {
  return {
    provider: "codex",
    operation: running,
    output: texts.map((text) => ({ type: "stdout", text })),
  };
}

function baselineApplyProviderUpdateProgress(
  current: ProviderInstallationUpdate | null,
  nextProgress: ProviderInstallationUpdateProgress,
  options: { outputLimit: number },
): ProviderInstallationUpdate {
  const previous = current?.operation.id === nextProgress.operation.id ? current : null;
  const limit = options.outputLimit;
  const output: ProviderInstallationUpdateOutput[] = [
    ...(previous?.output ?? []),
    ...nextProgress.output,
  ];
  let length = output.reduce((total, entry) => total + entry.text.length, 0);
  let truncated = previous?.truncated ?? false;
  while (length > limit && output.length > 1) {
    length -= output.shift()!.text.length;
    truncated = true;
  }
  const last = output.at(-1);
  if (last && last.text.length > limit) {
    output[output.length - 1] = { type: last.type, text: last.text.slice(-limit) };
    truncated = true;
  }
  return { operation: nextProgress.operation, output, ...(truncated ? { truncated: true } : {}) };
}

describe("applyProviderUpdateProgress", () => {
  it("appends output for the same update", () => {
    const first = applyProviderUpdateProgress(null, progress("a"), { outputLimit: 10 });
    const second = applyProviderUpdateProgress(first, progress("b"), { outputLimit: 10 });
    expect(second.output.map((entry) => entry.text)).toEqual(["a", "b"]);
    expect(second.truncated).toBeUndefined();
  });

  it("drops the oldest output beyond the limit and marks the update truncated", () => {
    let update = applyProviderUpdateProgress(null, progress("12345"), { outputLimit: 8 });
    update = applyProviderUpdateProgress(update, progress("6789"), { outputLimit: 8 });
    expect(update.output.map((entry) => entry.text)).toEqual(["6789"]);
    expect(update.truncated).toBe(true);

    update = applyProviderUpdateProgress(update, progress("abcdefghij"), { outputLimit: 8 });
    expect(update.output.map((entry) => entry.text)).toEqual(["cdefghij"]);
    expect(update.truncated).toBe(true);
  });

  it("starts a new update empty", () => {
    const first = applyProviderUpdateProgress(null, progress("123456789"), { outputLimit: 4 });
    const next = applyProviderUpdateProgress(
      first,
      { ...progress("x"), operation: { ...running, id: "update-2" } },
      { outputLimit: 4 },
    );
    expect(next.output.map((entry) => entry.text)).toEqual(["x"]);
    expect(next.truncated).toBeUndefined();
  });

  it("handles empty progress updates and preserves existing truncation state", () => {
    const emptyInitial = applyProviderUpdateProgress(null, progress(), { outputLimit: 10 });
    expect(emptyInitial.output).toEqual([]);
    expect(emptyInitial.truncated).toBeUndefined();

    const truncatedInitial = applyProviderUpdateProgress(null, progress("1234567890"), {
      outputLimit: 4,
    });
    const settled = applyProviderUpdateProgress(
      truncatedInitial,
      {
        provider: "codex",
        operation: {
          status: "succeeded",
          id: running.id,
          startedAt: running.startedAt,
          finishedAt: "2026-11-13T00:01:00.000Z",
        },
        output: [],
      },
      { outputLimit: 4 },
    );
    expect(settled.output).toEqual([{ type: "stdout", text: "7890" }]);
    expect(settled.output).not.toBe(truncatedInitial.output);
    expect(settled.truncated).toBe(true);
    expect(settled.operation.status).toBe("succeeded");
  });

  it("handles oversized entries in single and multi-chunk bursts while preserving stream type", () => {
    const prior = applyProviderUpdateProgress(null, progress("old-1", "old-2"), {
      outputLimit: 10,
    });

    // Oversized final entry drops all earlier chunks and keeps only its trailing slice.
    const oversizedLast = applyProviderUpdateProgress(
      prior,
      {
        provider: "codex",
        operation: running,
        output: [
          { type: "stdout", text: "mid" },
          { type: "stderr", text: "0123456789abcdef" },
        ],
      },
      { outputLimit: 6 },
    );
    expect(oversizedLast.output).toEqual([{ type: "stderr", text: "abcdef" }]);
    expect(oversizedLast.truncated).toBe(true);

    // Oversized non-final entry followed by a small entry drops the oversized one and keeps the small one.
    const oversizedMiddle = applyProviderUpdateProgress(
      prior,
      {
        provider: "codex",
        operation: running,
        output: [
          { type: "stderr", text: "0123456789abcdef" },
          { type: "stdout", text: "tail" },
        ],
      },
      { outputLimit: 6 },
    );
    expect(oversizedMiddle.output).toEqual([{ type: "stdout", text: "tail" }]);
    expect(oversizedMiddle.truncated).toBe(true);
  });

  it("handles large bursts exceeding the output limit in a single call", () => {
    const prior = applyProviderUpdateProgress(
      null,
      progress(...Array.from({ length: 100 }, (_, i) => `prev-${i}\n`)),
      { outputLimit: 1024 },
    );
    const burst = Array.from({ length: 5000 }, (_, i) => `line-${String(i).padStart(5, "0")}\n`);
    const nextProgress = progress(...burst);

    const actual = applyProviderUpdateProgress(prior, nextProgress, { outputLimit: 256 });
    const expected = baselineApplyProviderUpdateProgress(prior, nextProgress, { outputLimit: 256 });

    expect(actual).toEqual(expected);
    expect(actual.truncated).toBe(true);
    expect(actual.output.reduce((sum, entry) => sum + entry.text.length, 0)).toBeLessThanOrEqual(
      256,
    );
  });

  it("maintains rolling cap across many incremental updates and matches baseline", () => {
    const limit = 128;
    let opt: ProviderInstallationUpdate | null = null;
    let base: ProviderInstallationUpdate | null = null;

    for (let i = 0; i < 400; i += 1) {
      let batch: ProviderInstallationUpdateOutput[];
      if (i % 15 === 0) {
        batch = [];
      } else if (i % 29 === 0) {
        batch = [{ type: "stderr", text: "Z".repeat(limit + 37) }];
      } else {
        batch = Array.from({ length: (i % 4) + 1 }, (_, j) => ({
          type: (i + j) % 3 === 0 ? "stderr" : "stdout",
          text: `chunk-${i}-${j}:` + "x".repeat((i * 7 + j * 13) % 25),
        }));
      }
      const msg: ProviderInstallationUpdateProgress = {
        provider: "codex",
        operation: running,
        output: batch,
      };
      opt = applyProviderUpdateProgress(opt, msg, { outputLimit: limit });
      base = baselineApplyProviderUpdateProgress(base, msg, { outputLimit: limit });
      expect(opt).toEqual(base);
    }
  });

  it("matches baseline on zero-length entries and boundary limits", () => {
    const cases: Array<{
      prev: ProviderInstallationUpdateOutput[];
      prevTruncated?: boolean;
      incoming: ProviderInstallationUpdateOutput[];
      limit: number;
    }> = [
      {
        prev: [
          { type: "stdout", text: "abc" },
          { type: "stdout", text: "" },
        ],
        incoming: [{ type: "stdout", text: "def" }],
        limit: 5,
      },
      {
        prev: [
          { type: "stdout", text: "" },
          { type: "stdout", text: "abc" },
        ],
        incoming: [{ type: "stdout", text: "def" }],
        limit: 5,
      },
      {
        prev: [{ type: "stdout", text: "" }],
        incoming: [{ type: "stdout", text: "" }],
        limit: 0,
      },
      {
        prev: [{ type: "stdout", text: "a" }],
        incoming: [{ type: "stdout", text: "" }],
        limit: 0,
      },
      {
        prev: [{ type: "stdout", text: "" }],
        incoming: [{ type: "stdout", text: "a" }],
        limit: 0,
      },
      {
        prev: [
          { type: "stdout", text: "ab" },
          { type: "stdout", text: "cd" },
        ],
        incoming: [],
        limit: 2,
      },
      {
        prev: [{ type: "stdout", text: "abcdef" }],
        incoming: [],
        limit: 3,
      },
      {
        prev: [
          { type: "stdout", text: "" },
          { type: "stdout", text: "" },
        ],
        incoming: [{ type: "stdout", text: "12345" }],
        limit: 5,
      },
    ];

    for (const c of cases) {
      const current: ProviderInstallationUpdate = {
        operation: running,
        output: c.prev,
        ...(c.prevTruncated ? { truncated: true } : {}),
      };
      const msg: ProviderInstallationUpdateProgress = {
        provider: "codex",
        operation: running,
        output: c.incoming,
      };
      const actual = applyProviderUpdateProgress(current, msg, { outputLimit: c.limit });
      const expected = baselineApplyProviderUpdateProgress(current, msg, { outputLimit: c.limit });
      expect(actual).toEqual(expected);
    }
  });
});
