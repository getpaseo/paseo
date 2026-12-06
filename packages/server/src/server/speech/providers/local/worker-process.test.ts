import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";

import { parsePcm16MonoWav } from "../../audio.js";
import type { TurnDetectionSession } from "../../turn-detection-provider.js";
import { SherpaSileroTurnDetectionProvider } from "./sherpa/silero-vad-provider.js";
import { LocalSpeechWorkerClient, WorkerBackedTurnDetectionProvider } from "./worker-client.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    // Windows may briefly retain directory handles while a child process exits;
    // async rm honors retryDelay backoff whereas rmSync retries with zero delay.
    await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

async function feedRecordingAndAwaitSpeechStarted(session: TurnDetectionSession): Promise<void> {
  const speechStarted = once(session as unknown as EventEmitter, "speech_started");
  await session.connect();

  const wavPath = fileURLToPath(
    new URL("../../../../../../app/e2e/support/fixtures/recording.wav", import.meta.url),
  );
  const { sampleRate, pcm16 } = parsePcm16MonoWav(await readFile(wavPath));
  expect(sampleRate).toBe(session.requiredSampleRate);

  const chunkBytes = 3200;
  for (let offset = 0; offset < pcm16.length; offset += chunkBytes) {
    session.appendPcm16(pcm16.subarray(offset, Math.min(pcm16.length, offset + chunkBytes)));
  }
  session.appendPcm16(Buffer.alloc(16000 * 2));
  session.flush();

  await speechStarted;
  session.close();
}

async function waitForPidExit(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("Local speech worker process (real sherpa-onnx-node)", () => {
  it("loads Silero VAD and detects speech under a non-ASCII modelsDir without mutating parent cwd", async () => {
    const parentCwdBefore = process.cwd();
    const root = mkdtempSync(path.join(tmpdir(), "paseo-non-ascii-vad-"));
    tempDirs.push(root);

    // Intentionally leave modelsDir uncreated so the worker must create it before chdir.
    const modelsDir = path.join(root, "한글사용자", ".paseo", "models", "local-speech");

    const stderrChunks: string[] = [];
    let workerPid: number | null = null;
    const logger = pino(
      { level: "debug" },
      {
        write(line: string) {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.stderr === "string") {
            stderrChunks.push(parsed.stderr);
          }
          if (
            parsed.msg === "Local speech worker spawned" &&
            typeof parsed.workerPid === "number"
          ) {
            workerPid = parsed.workerPid;
          }
        },
      },
    );

    const client = new LocalSpeechWorkerClient({
      logger,
      config: {
        modelsDir,
        voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
        dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
        voiceTtsModel: "kokoro-en-v0_19",
      },
      requestTimeoutMs: 30_000,
    });

    try {
      const provider = new WorkerBackedTurnDetectionProvider(client);
      const session = provider.createSession({ logger });
      await feedRecordingAndAwaitSpeechStarted(session);

      expect(existsSync(path.join(modelsDir, "silero-vad", "silero_vad.onnx"))).toBe(true);
      expect(process.cwd()).toBe(parentCwdBefore);

      const stderrOutput = stderrChunks.join("\n");
      expect(stderrOutput).not.toMatch(/does not exist|vad is nullptr|Errors in config/i);
    } finally {
      client.shutdown();
      if (workerPid !== null) {
        // Wait for the Windows worker process to exit so it releases its cwd handle before cleanup.
        await waitForPidExit(workerPid);
      }
      expect(process.cwd()).toBe(parentCwdBefore);
    }
  }, 30_000);

  it("loads bundled Silero VAD fallback when cwd is a non-ASCII directory", async () => {
    const prevCwd = process.cwd();
    const root = mkdtempSync(path.join(tmpdir(), "paseo-bundled-vad-"));
    tempDirs.push(root);
    const nonAsciiCwd = path.join(root, "한글사용자", "models");
    mkdirSync(nonAsciiCwd, { recursive: true });

    try {
      process.chdir(nonAsciiCwd);
      const provider = new SherpaSileroTurnDetectionProvider({}, pino({ level: "silent" }));
      const session = provider.createSession({ logger: pino({ level: "silent" }) });
      await feedRecordingAndAwaitSpeechStarted(session);
    } finally {
      process.chdir(prevCwd);
    }
  }, 30_000);
});
