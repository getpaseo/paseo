import { existsSync } from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { createTempDir } from "../../../../../test-utils/temp-dir.js";
import { ensureSileroVadModel, materializeSileroVadModel } from "./silero-vad-provider.js";
import { resolveBundledSileroVadModelPath } from "./silero-vad-session.js";

describe("ensureSileroVadModel", () => {
  it("does not leave a truncated model cached when a write fails and succeeds on retry", async () => {
    const modelsDir = await createTempDir("paseo-silero-vad-atomic-");
    const logger = pino({ level: "silent" });
    const expectedBytes = await readFile(resolveBundledSileroVadModelPath());
    const destDir = path.join(modelsDir, "silero-vad");
    const destPath = path.join(destDir, "silero_vad.onnx");

    // Simulate a partial write failing mid-copy (e.g. EFBIG / ENOSPC after writing a prefix).
    await expect(
      materializeSileroVadModel({
        modelsDir,
        logger,
        atomicWrite: {
          open: async (tempPath, flags) => {
            const realHandle = await open(tempPath, flags);
            return {
              async writeFile(data) {
                const prefix =
                  typeof data === "string" ? data.slice(0, 1024) : data.subarray(0, 512 * 1024);
                await realHandle.writeFile(prefix);
                const err = Object.assign(new Error("EFBIG: file too large"), { code: "EFBIG" });
                throw err;
              },
              sync: () => realHandle.sync(),
              close: () => realHandle.close(),
            };
          },
        },
      }),
    ).rejects.toThrow(/EFBIG/);

    // Neither a truncated destination file nor a leftover temp file may remain.
    expect(existsSync(destPath)).toBe(false);
    expect(await readdir(destDir)).toEqual([]);

    // Retrying materializes the full model bytes cleanly.
    const resolved = await ensureSileroVadModel(modelsDir, logger);
    expect(resolved).toBe(destPath);
    expect(await readFile(destPath)).toEqual(expectedBytes);
  });
});
