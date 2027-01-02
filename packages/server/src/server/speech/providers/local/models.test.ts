import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { describe, expect, onTestFinished, test } from "vitest";

import { TinyAsr } from "./tinyasr.js";
import { LocalSpeechModelLibrary } from "./model-library.js";
import {
  LocalSttModelIdSchema,
  LocalTtsModelIdSchema,
  getLocalSpeechModelDir,
  listLocalSpeechModels,
} from "./models.js";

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
  test("each TinyASR pack selects its own weights and only multilingual packs require TinyLID", () => {
    const packs = listLocalSpeechModels().filter((model) => model.id.startsWith("tinyasr-"));
    expect(new Set(packs.map((model) => model.id)).size).toBe(39);
    for (const pack of packs) {
      const id = LocalSttModelIdSchema.parse(pack.id);
      expect(pack.requiredFiles.filter((file) => file.endsWith(".tzf"))).toEqual([
        id.slice("tinyasr-".length) + ".tzf",
      ]);
      expect(pack.requiredFiles.includes("tinylid.bin")).toBe(pack.languages.length > 1);
    }
  });

  test("Greek can be installed and removed independently of multilingual TinyASR", async () => {
    const id = "tinyasr-el";
    expect(LocalSttModelIdSchema.parse(id)).toBe(id);
    expect(LocalTtsModelIdSchema.safeParse(id).success).toBe(false);
    expect(LocalSttModelIdSchema.safeParse("tinyasr-unknown").success).toBe(false);
    const root = mkdtempSync(path.join(tmpdir(), "paseo-greek-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const library = new LocalSpeechModelLibrary(root, logger);
    const model = listLocalSpeechModels().find((entry) => entry.id === id)!;
    expect(model).toMatchObject({
      label: "TinyASR (Greek)",
      languages: ["el"],
      requiredFiles: ["tinyasr.wasm", "silero_vad.onnx", "el.tzf"],
    });
    const dir = getLocalSpeechModelDir(root, id);
    mkdirSync(dir);
    for (const file of model.requiredFiles) writeFileSync(path.join(dir, file), "fixture");
    const other = "tinyasr-en-ru-uk";
    mkdirSync(getLocalSpeechModelDir(root, other));
    expect(await library.listMissing([id, other])).toEqual([other]);
    await library.delete(id);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(getLocalSpeechModelDir(root, other))).toBe(true);
  });

  test("TinyASR is selectable for recognition only and requires the complete bundle", async () => {
    const id = "tinyasr-en-ru-uk";
    expect(LocalSttModelIdSchema.parse(id)).toBe(id);
    expect(LocalTtsModelIdSchema.safeParse(id).success).toBe(false);
    const root = mkdtempSync(path.join(tmpdir(), "paseo-tinyasr-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const library = new LocalSpeechModelLibrary(root, logger);
    const dir = getLocalSpeechModelDir(root, id);
    mkdirSync(dir);
    const model = listLocalSpeechModels().find((entry) => entry.id === id)!;
    expect(model.languages).toEqual(["en", "ru", "uk"]);
    for (const file of model.requiredFiles) {
      expect(await library.listMissing([id])).toEqual([id]);
      writeFileSync(path.join(dir, file), "fixture");
    }
    expect(await library.listMissing([id])).toEqual([]);
    await expect(TinyAsr.load(dir, id)).rejects.toThrow("Invalid TinyASR runtime");
    await library.delete(id);
    expect(existsSync(dir)).toBe(false);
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
