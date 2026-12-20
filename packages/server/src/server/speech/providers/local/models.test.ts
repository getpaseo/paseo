import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { describe, expect, onTestFinished, test } from "vitest";

import { LocalSpeechModelLibrary } from "./model-library.js";
import { getLocalSpeechModelDir, listLocalSpeechModels } from "./models.js";

const logger = pino({ level: "silent" });
const modelId = "parakeet-tdt-0.6b-v2-int8";
const spec = listLocalSpeechModels().find((model) => model.id === modelId)!;

function writeCompleteModel(modelDir: string): void {
  mkdirSync(modelDir, { recursive: true });
  for (const file of spec.requiredFiles) {
    writeFileSync(path.join(modelDir, file), `complete ${file}`.padEnd(64_000, "."));
  }
}

function setupModelsDirWithArchive(): { modelsDir: string; modelDir: string; archive: string } {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-local-models-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "source");
  writeCompleteModel(path.join(sourceRoot, spec.extractedDir));
  const modelsDir = path.join(root, "models");
  const archive = path.join(
    modelsDir,
    ".downloads",
    path.basename(new URL(spec.archiveUrl).pathname),
  );
  mkdirSync(path.dirname(archive), { recursive: true });
  execFileSync("tar", ["cf", archive, "-C", sourceRoot, spec.extractedDir]);
  return { modelsDir, modelDir: getLocalSpeechModelDir(modelsDir, modelId), archive };
}

describe("local speech models", () => {
  test("Cohere Transcribe is incomplete without the encoder's external weights", async () => {
    const modelsDir = mkdtempSync(path.join(tmpdir(), "paseo-local-models-"));
    onTestFinished(() => rmSync(modelsDir, { recursive: true, force: true }));
    const library = new LocalSpeechModelLibrary(modelsDir, logger);
    const id = "cohere-transcribe-int8";
    const dir = path.join(modelsDir, "sherpa-onnx-cohere-transcribe-14-lang-int8-2026-04-01");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "encoder.int8.onnx"), "encoder");
    writeFileSync(path.join(dir, "tokens.txt"), "tokens");
    writeFileSync(path.join(dir, "decoder.int8.onnx"), "decoder");
    expect(await library.listMissing([id])).toEqual([id]);
    writeFileSync(path.join(dir, "encoder.int8.onnx.data"), "weights");
    expect(await library.listMissing([id])).toEqual([]);
    expect((await library.list()).find((entry) => entry.spec.id === id)).toMatchObject({
      spec: {
        kind: "stt-offline",
        label: "Cohere Transcribe",
        languages: expect.arrayContaining(["es", "ko"]),
      },
      state: { status: "installed" },
    });
  });

  test("rejects an invalid archive left by an interrupted extraction", async () => {
    // An interrupted extraction leaves the archive in .downloads and a truncated file in place.
    const { modelsDir, modelDir, archive } = setupModelsDirWithArchive();
    writeCompleteModel(modelDir);
    const encoder = path.join(modelDir, spec.requiredFiles[0]);
    truncateSync(encoder, 1_000);

    const library = new LocalSpeechModelLibrary(modelsDir, logger);
    expect(await library.listMissing([modelId])).toEqual([modelId]);

    await expect(library.download(modelId)).rejects.toThrow(/size mismatch/);

    expect(existsSync(archive)).toBe(false);
    expect(existsSync(modelDir)).toBe(false);
    expect(await library.listMissing([modelId])).toEqual([modelId]);
    expect((await library.list()).find((entry) => entry.spec.id === modelId)?.state.status).toBe(
      "failed",
    );
  });

  test("lists install state and deletes an installed model", async () => {
    const { modelsDir, modelDir, archive } = setupModelsDirWithArchive();
    const library = new LocalSpeechModelLibrary(modelsDir, logger);
    const stateOf = async () =>
      (await library.list()).find((entry) => entry.spec.id === modelId)?.state;

    expect(await stateOf()).toEqual({ status: "not_installed" });
    rmSync(archive);
    writeCompleteModel(modelDir);
    expect(await stateOf()).toEqual({ status: "installed" });

    await library.delete(modelId);

    expect(await stateOf()).toEqual({ status: "not_installed" });
    expect(existsSync(getLocalSpeechModelDir(modelsDir, modelId))).toBe(false);
  });
});
