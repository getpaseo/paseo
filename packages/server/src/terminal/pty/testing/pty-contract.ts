import { describe, expect, it } from "vitest";
import { stripVTControlCharacters } from "node:util";
import type { Pty, PtyBackend, PtyCloseBudget, PtyExit } from "../index.js";

export interface PtyContractProgram {
  command: string;
  args: readonly string[];
  /** Optional cleanup invoked if a test fails before closing the program. */
  cleanup?: () => Promise<void>;
}

export interface LivePtyContractProgram extends PtyContractProgram {
  /** Verifies whether the launched program is currently alive. */
  isAlive: () => Promise<boolean>;
}

export interface Utf8OutputAssertionInput {
  raw: string;
  stripped: string;
  chunk: string;
  repeat: number;
}

export interface PtyContractHarness {
  readonly backend: PtyBackend;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly largeInputBytes: number;
  /** Verifies burst-line output according to the backend's byte-stream vs ConPTY rendering model. */
  readonly assertManyLinesOutput: (stripped: string) => void;
  /** Verifies multibyte UTF-8 output according to the backend's rendering model. */
  readonly assertUtf8Output: (input: Utf8OutputAssertionInput) => void;
  readonly programs: {
    forever(): LivePtyContractProgram;
    stubborn(): LivePtyContractProgram;
    manyLines(count: number): PtyContractProgram;
    exitWith(code: number): PtyContractProgram;
    reportSize(): PtyContractProgram;
    utf8Burst(input: { chunk: string; repeat: number }): PtyContractProgram;
    countStdin(targetBytes: number): PtyContractProgram;
    echoArgv(argv: readonly string[]): PtyContractProgram;
    missing(): PtyContractProgram;
  };
}

interface SpawnedContractSession {
  pty: Pty;
  get text(): string;
  readonly exits: PtyExit[];
  get afterExitChunks(): number;
  readonly callbackRanBeforeSpawnReturned: boolean;
  readonly exited: Promise<void>;
}

const DEFAULT_CLOSE_BUDGET: PtyCloseBudget = {
  gracefulTimeoutMs: 2_000,
  forceTimeoutMs: 1_000,
};
const WAIT_TIMEOUT_MS = 15_000;

function stripAnsi(text: string): string {
  return stripVTControlCharacters(text);
}

async function waitUntil(predicate: () => boolean): Promise<boolean> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

function replyToConptyQueries(pty: Pty, chunk: string): void {
  if (chunk.includes("\x1b[c") || chunk.includes("\x1b[0c")) {
    pty.write("\x1b[?1;2c");
  }
  if (chunk.includes("\x1b[6n")) {
    pty.write("\x1b[1;1R");
  }
}

export function assertExactManyLinesOutput(stripped: string): void {
  const firstLineIndex = stripped.indexOf("line-0");
  const midLineIndex = stripped.indexOf("line-1999");
  const finalLineIndex = stripped.lastIndexOf("line-3999");
  const lastIndex = stripped.lastIndexOf("LAST");
  expect(firstLineIndex).toBeGreaterThanOrEqual(0);
  expect(midLineIndex).toBeGreaterThan(firstLineIndex);
  expect(finalLineIndex).toBeGreaterThan(midLineIndex);
  expect(lastIndex).toBeGreaterThan(finalLineIndex);
}

export function assertScreenRenderedManyLinesOutput(stripped: string): void {
  const finalLineIndex = stripped.lastIndexOf("line-3999");
  const lastIndex = stripped.lastIndexOf("LAST");
  expect(finalLineIndex).toBeGreaterThanOrEqual(0);
  expect(lastIndex).toBeGreaterThan(finalLineIndex);
}

export function assertExactUtf8Output(input: Utf8OutputAssertionInput): void {
  expect(input.raw).not.toContain("\ufffd");
  expect(input.stripped).toContain(input.chunk);
  expect(input.raw).toBe(input.chunk.repeat(input.repeat) + "END");
}

export function assertScreenRenderedUtf8Output(input: Utf8OutputAssertionInput): void {
  expect(input.raw).not.toContain("\ufffd");
  const firstChunkIndex = input.stripped.indexOf(input.chunk);
  const endIndex = input.stripped.lastIndexOf("END");
  expect(firstChunkIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(firstChunkIndex);
}

export function describePtyContract(
  suiteName: string,
  createHarness: () => PtyContractHarness,
): void {
  describe(suiteName, () => {
    function spawnProgram(input: {
      harness: PtyContractHarness;
      program: PtyContractProgram;
      cols?: number;
      rows?: number;
    }): SpawnedContractSession {
      const { harness, program } = input;
      let text = "";
      const exits: PtyExit[] = [];
      let afterExitChunks = 0;
      let returned = false;
      let callbackRanBeforeSpawnReturned = false;
      let resolveExited!: () => void;
      const exited = new Promise<void>((resolve) => {
        resolveExited = resolve;
      });

      let pty!: Pty;
      pty = harness.backend.spawn({
        command: program.command,
        args: program.args,
        cwd: harness.cwd,
        env: harness.env,
        cols: input.cols ?? 80,
        rows: input.rows ?? 24,
        onOutput(data) {
          if (!returned) {
            callbackRanBeforeSpawnReturned = true;
          }
          if (exits.length > 0) {
            afterExitChunks += 1;
          }
          text += data;
          if (harness.backend.keepsOwnScreen) {
            replyToConptyQueries(pty, data);
          }
        },
        onExit(exit) {
          if (!returned) {
            callbackRanBeforeSpawnReturned = true;
          }
          exits.push(exit);
          resolveExited();
        },
      });
      returned = true;

      return {
        pty,
        get text() {
          return text;
        },
        exits,
        get afterExitChunks() {
          return afterExitChunks;
        },
        get callbackRanBeforeSpawnReturned() {
          return callbackRanBeforeSpawnReturned;
        },
        exited,
      };
    }

    it("1. reports a positive pid once started and never invokes callbacks before spawn returns", async () => {
      const harness = createHarness();
      const program = harness.programs.forever();
      const session = spawnProgram({ harness, program });
      try {
        await session.pty.started;
        expect(session.callbackRanBeforeSpawnReturned).toBe(false);
        expect(session.pty.pid).not.toBeNull();
        expect(session.pty.pid!).toBeGreaterThan(0);
        expect(await waitUntil(() => stripAnsi(session.text).includes("READY"))).toBe(true);
        expect(await program.isAlive()).toBe(true);

        await session.pty.close(DEFAULT_CLOSE_BUDGET);

        expect(await program.isAlive()).toBe(false);
      } finally {
        await session.pty.close(DEFAULT_CLOSE_BUDGET);
        await program.cleanup?.();
      }
    }, 20_000);

    it("2. delivers all output before reporting exit exactly once", async () => {
      const harness = createHarness();
      const session = spawnProgram({ harness, program: harness.programs.manyLines(4_000) });
      await session.exited;

      harness.assertManyLinesOutput(stripAnsi(session.text));
      expect(session.exits).toHaveLength(1);
      expect(session.afterExitChunks).toBe(0);
    }, 20_000);

    it("3. reports exact exitCode with null signal and stays silent after exit", async () => {
      const harness = createHarness();
      const session = spawnProgram({ harness, program: harness.programs.exitWith(42) });
      await session.exited;
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(session.exits).toEqual([{ exitCode: 42, signal: null }]);
      expect(session.afterExitChunks).toBe(0);
    }, 20_000);

    it("4. applies resize issued immediately after spawn before started resolves", async () => {
      const harness = createHarness();
      const program = harness.programs.reportSize();
      const session = spawnProgram({ harness, program });
      try {
        session.pty.resize(101, 33);
        const matched = await waitUntil(() => stripAnsi(session.text).includes("SIZE=101x33"));
        expect(matched, `Observed output: ${stripAnsi(session.text).slice(-120)}`).toBe(true);
      } finally {
        await session.pty.close(DEFAULT_CLOSE_BUDGET);
        await program.cleanup?.();
      }
    }, 20_000);

    it("5. ignores write, resize, hangUp, and close after exit without throwing", async () => {
      const harness = createHarness();
      const session = spawnProgram({ harness, program: harness.programs.exitWith(0) });
      await session.exited;

      expect(() => session.pty.resize(90, 20)).not.toThrow();
      expect(() => session.pty.write("x")).not.toThrow();
      expect(() => session.pty.hangUp()).not.toThrow();
      await expect(session.pty.close(DEFAULT_CLOSE_BUDGET)).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(session.exits).toHaveLength(1);
      expect(session.afterExitChunks).toBe(0);
    }, 20_000);

    it("6. handles repeated hangUp immediately after spawn with one exit", async () => {
      const harness = createHarness();
      const program = harness.programs.forever();
      const session = spawnProgram({ harness, program });
      try {
        session.pty.hangUp();
        session.pty.hangUp();
        await session.exited;
        await new Promise((resolve) => setTimeout(resolve, 150));

        expect(session.exits).toHaveLength(1);
      } finally {
        await session.pty.close(DEFAULT_CLOSE_BUDGET);
        await program.cleanup?.();
      }
    }, 20_000);

    it("7. deduplicates concurrent close calls and leaves the program gone on resolve", async () => {
      const harness = createHarness();
      const program = harness.programs.forever();
      const session = spawnProgram({ harness, program });
      try {
        expect(await waitUntil(() => stripAnsi(session.text).includes("READY"))).toBe(true);

        const first = session.pty.close(DEFAULT_CLOSE_BUDGET);
        const second = session.pty.close(DEFAULT_CLOSE_BUDGET);
        session.pty.hangUp();
        await Promise.all([first, second]);

        // Assert the program is already gone as soon as close() resolves (before any settle wait).
        expect(await program.isAlive()).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 150));

        expect(session.exits).toHaveLength(1);
      } finally {
        await session.pty.close(DEFAULT_CLOSE_BUDGET);
        await program.cleanup?.();
      }
    }, 20_000);

    it("8. escalates close on a stubborn program and proves the program is gone when close resolves", async () => {
      const harness = createHarness();
      const program = harness.programs.stubborn();
      const session = spawnProgram({ harness, program });
      try {
        expect(await waitUntil(() => stripAnsi(session.text).includes("READY"))).toBe(true);
        expect(await program.isAlive()).toBe(true);

        await session.pty.close({ gracefulTimeoutMs: 300, forceTimeoutMs: 1_500 });

        expect(await program.isAlive()).toBe(false);
        expect(session.exits).toHaveLength(1);
      } finally {
        await session.pty.close(DEFAULT_CLOSE_BUDGET);
        await program.cleanup?.();
      }
    }, 20_000);

    it("9. preserves multi-byte UTF-8 sequences split across reads without replacement characters", async () => {
      const harness = createHarness();
      const chunk = "日本語🙂";
      const repeat = 8_000;
      const session = spawnProgram({
        harness,
        program: harness.programs.utf8Burst({ chunk, repeat }),
      });
      await session.exited;

      harness.assertUtf8Output({
        raw: session.text,
        stripped: stripAnsi(session.text),
        chunk,
        repeat,
      });
    }, 20_000);

    it("10. delivers large input payloads intact", async () => {
      const harness = createHarness();
      const totalBytes = harness.largeInputBytes;
      const program = harness.programs.countStdin(totalBytes);
      const session = spawnProgram({ harness, program });
      try {
        expect(await waitUntil(() => stripAnsi(session.text).includes("READY"))).toBe(true);
        session.pty.write("x".repeat(totalBytes));

        const matched = await waitUntil(() =>
          stripAnsi(session.text).includes(`GOT=${totalBytes}`),
        );
        expect(matched, `Observed output: ${stripAnsi(session.text).slice(-120)}`).toBe(true);
      } finally {
        await session.pty.close(DEFAULT_CLOSE_BUDGET);
        await program.cleanup?.();
      }
    }, 20_000);

    it("11. round-trips special characters and empty strings in args", async () => {
      const harness = createHarness();
      const argv = ["a b", 'q"q', "日", "&|^%", ""];
      const session = spawnProgram({
        harness,
        program: harness.programs.echoArgv(argv),
        cols: 300,
      });
      await session.exited;

      expect(stripAnsi(session.text)).toContain(JSON.stringify(argv));
    }, 20_000);

    it("12. rejects a missing program synchronously with a launch error", () => {
      const harness = createHarness();
      const program = harness.programs.missing();

      let thrownError: unknown = null;
      try {
        spawnProgram({ harness, program });
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toBeInstanceOf(Error);
      const err = thrownError as NodeJS.ErrnoException;
      const isExpectedLaunchError =
        err.code === "ENOENT" || /file not found|enoent|cannot find/i.test(err.message);
      expect(
        isExpectedLaunchError,
        `Unexpected non-launch error: ${err.name}: ${err.message}`,
      ).toBe(true);
    }, 20_000);
  });
}
