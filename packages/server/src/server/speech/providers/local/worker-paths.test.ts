import path from "node:path";
import { describe, expect, it } from "vitest";

import { getLocalSpeechModelDir } from "./models.js";
import {
  joinSherpaModelPath,
  resolveSherpaRelativePath,
  WorkerModelsDirScope,
} from "./worker-paths.js";

describe("worker-paths", () => {
  it("resolves STT, TTS, and VAD paths under a Windows non-ASCII modelsDir to pure ASCII relative paths", () => {
    const modelsDir = "C:\\Users\\한글사용자\\.paseo\\models\\local-speech";

    const sttModelDir = path.win32.join(modelsDir, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8");
    const ttsModelDir = path.win32.join(modelsDir, "vits-piper-en_US-libritts_r-medium-int8");
    const vadModelFile = path.win32.join(modelsDir, "silero-vad", "silero_vad.onnx");

    const relSttDir = resolveSherpaRelativePath(modelsDir, sttModelDir, path.win32);
    const relTtsDir = resolveSherpaRelativePath(modelsDir, ttsModelDir, path.win32);
    const relVadFile = resolveSherpaRelativePath(modelsDir, vadModelFile, path.win32);

    expect(relSttDir).toBe("sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8");
    expect(relTtsDir).toBe("vits-piper-en_US-libritts_r-medium-int8");
    expect(relVadFile).toBe("silero-vad/silero_vad.onnx");

    expect(joinSherpaModelPath(relSttDir, "tokens.txt")).toBe(
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/tokens.txt",
    );
    expect(joinSherpaModelPath(relTtsDir, "espeak-ng-data")).toBe(
      "vits-piper-en_US-libritts_r-medium-int8/espeak-ng-data",
    );

    for (const value of [relSttDir, relTtsDir, relVadFile]) {
      expect(value).toMatch(/^[\x20-\x7e]+$/);
      expect(value).not.toContain("\\");
    }
  });

  it("resolves modelsDir itself to '.'", () => {
    const modelsDir = "C:\\Users\\한글사용자\\.paseo\\models\\local-speech";
    expect(resolveSherpaRelativePath(modelsDir, modelsDir, path.win32)).toBe(".");
    expect(joinSherpaModelPath(".", "tokens.txt")).toBe("tokens.txt");
  });

  it("rejects paths that escape modelsDir via '..' or sibling prefixes or another drive", () => {
    const modelsDir = "C:\\Users\\한글사용자\\.paseo\\models\\local-speech";

    expect(() =>
      resolveSherpaRelativePath(
        modelsDir,
        "C:\\Users\\한글사용자\\.paseo\\models\\other.onnx",
        path.win32,
      ),
    ).toThrow(/escapes modelsDir/);

    expect(() =>
      resolveSherpaRelativePath(
        modelsDir,
        "C:\\Users\\한글사용자\\.paseo\\models\\local-speech-evil\\tokens.txt",
        path.win32,
      ),
    ).toThrow(/escapes modelsDir/);

    expect(() =>
      resolveSherpaRelativePath(modelsDir, "D:\\models\\silero_vad.onnx", path.win32),
    ).toThrow(/escapes modelsDir/);

    expect(() =>
      resolveSherpaRelativePath(modelsDir, "..\\outside\\tokens.txt", path.win32),
    ).toThrow(/escapes modelsDir/);
  });

  it("works with getLocalSpeechModelDir on the active platform", () => {
    const modelsDir = path.resolve("/tmp", "한글사용자", ".paseo", "models", "local-speech");
    const modelDir = getLocalSpeechModelDir(modelsDir, "parakeet-tdt-0.6b-v2-int8");
    expect(resolveSherpaRelativePath(modelsDir, modelDir)).toBe(
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8",
    );
  });
  it("creates missing modelsDir before chdir, chdirs only once per modelsDir, and re-chdirs when changed", () => {
    const events: string[] = [];
    const scope = new WorkerModelsDirScope({
      mkdirSync(target, options) {
        events.push(`mkdir:${target}:${String(options?.recursive)}`);
      },
      chdir(target) {
        events.push(`chdir:${target}`);
      },
    });

    const dirA = path.resolve("/tmp", "한글사용자", "models-a");
    const dirB = path.resolve("/tmp", "한글사용자", "models-b");

    expect(scope.enterModelsDir(`${dirA}${path.sep}`)).toBe(dirA);
    expect(scope.enterModelsDir(dirA)).toBe(dirA);
    expect(scope.resolveRelative(dirA, path.join(dirA, "silero-vad", "silero_vad.onnx"))).toBe(
      "silero-vad/silero_vad.onnx",
    );

    expect(events).toEqual([`mkdir:${dirA}:true`, `chdir:${dirA}`]);

    expect(scope.enterModelsDir(dirB)).toBe(dirB);
    expect(events).toEqual([
      `mkdir:${dirA}:true`,
      `chdir:${dirA}`,
      `mkdir:${dirB}:true`,
      `chdir:${dirB}`,
    ]);
  });

  it("returns to modelsDir when loading from a model directory fails", () => {
    const chdirs: string[] = [];
    const scope = new WorkerModelsDirScope({
      mkdirSync() {},
      chdir(target) {
        chdirs.push(target);
      },
    });
    const modelsDir = path.resolve("/tmp", "models");
    const modelDir = path.join(modelsDir, "parakeet");

    const failToLoad = () => {
      throw new Error("load failed");
    };

    expect(() => scope.loadFromModelDir(modelsDir, modelDir, failToLoad)).toThrow("load failed");
    expect(chdirs).toEqual([modelsDir, modelDir, modelsDir]);
  });

  it("keeps relative modelsDir anchored to initial baseCwd across repeated calls", () => {
    const baseCwd = path.resolve("/tmp", "app-root");
    const expectedModelsDir = path.join(baseCwd, "models", "한글");
    const events: string[] = [];
    const scope = new WorkerModelsDirScope({
      baseCwd,
      mkdirSync(target) {
        events.push(`mkdir:${target}`);
      },
      chdir(target) {
        events.push(`chdir:${target}`);
      },
    });

    expect(scope.enterModelsDir("models/한글")).toBe(expectedModelsDir);
    expect(scope.enterModelsDir("models/한글")).toBe(expectedModelsDir);
    expect(
      scope.resolveRelative(
        "models/한글",
        path.join(expectedModelsDir, "silero-vad", "silero_vad.onnx"),
      ),
    ).toBe("silero-vad/silero_vad.onnx");
    expect(events).toEqual([`mkdir:${expectedModelsDir}`, `chdir:${expectedModelsDir}`]);
  });
});
