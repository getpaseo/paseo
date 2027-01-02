import { writeFileSync } from "node:fs";
import path from "node:path";
import pino from "pino";
import { afterAll, describe, expect, it } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../../../../../test-utils/temp-dir.js";
import { TranscribeCppSTT, type TranscribeCppBinding } from "./transcribe-cpp-stt.js";

const dir = createTempDirSync("paseo-transcribe-cpp-", { cleanup: "manual" });
const modelPath = path.join(dir, "model.gguf");
writeFileSync(modelPath, "stand-in");
afterAll(() => removeTempDirSync(dir));

function fakeBinding(devices: { deviceType: string }[] = []) {
  const loads: Record<string, unknown>[] = [];
  const languages: (string | undefined)[] = [];
  const binding: TranscribeCppBinding = {
    getAvailableBackendsAsync: async () => devices,
    TranscribeModel: {
      load: async (_path, options) => {
        loads.push(options);
        return {
          transcribe: async (_pcm, run) => {
            languages.push(run?.language);
            return { text: " hello " };
          },
          dispose: () => {},
        };
      },
    },
  };
  return { binding, loads, languages };
}

function provider(binding: TranscribeCppBinding, device?: "auto" | "gpu" | "cpu") {
  return new TranscribeCppSTT(
    { modelPath, device, loadBinding: async () => binding },
    pino({ level: "silent" }),
  );
}

const speech = Buffer.from(new Int16Array(1600).fill(8000).buffer);

describe("transcribe.cpp speech-to-text", () => {
  const gpu = { deviceType: "gpu" };

  it.each([
    ["auto", [gpu], { backend: "auto" }],
    ["cpu", [gpu], { backend: "cpu" }],
    ["gpu", [{ deviceType: "cpu" }, gpu], { device: gpu }],
    ["gpu", [{ deviceType: "cpu" }], { backend: "auto" }],
  ] as const)("loads with device %s on %j", async (device, devices, options) => {
    const fake = fakeBinding([...devices]);
    await provider(fake.binding, device).transcribeAudio(speech, "audio/pcm;rate=16000");
    expect(fake.loads).toEqual([options]);
  });

  it("returns trimmed text and passes the primary language subtag", async () => {
    const fake = fakeBinding();
    const stt = provider(fake.binding);
    const result = await stt.transcribeAudio(speech, "audio/pcm;rate=16000", "de-AT");
    await stt.transcribeAudio(speech, "audio/pcm;rate=16000", "auto");
    expect(result.text).toBe("hello");
    expect(fake.languages).toEqual(["de", undefined]);
    expect(fake.loads).toHaveLength(1);
  });

  it("does not load the model for silence", async () => {
    const fake = fakeBinding();
    const result = await provider(fake.binding).transcribeAudio(
      Buffer.alloc(3200),
      "audio/pcm;rate=16000",
    );
    expect(result).toMatchObject({ text: "", isLowConfidence: true });
    expect(fake.loads).toEqual([]);
  });

  it("names a model file that is missing", async () => {
    const stt = new TranscribeCppSTT(
      { modelPath: path.join(dir, "absent.gguf"), loadBinding: async () => fakeBinding().binding },
      pino({ level: "silent" }),
    );
    await expect(stt.transcribeAudio(speech, "audio/pcm;rate=16000")).rejects.toThrow(
      "Missing transcribe.cpp GGUF model file: absent.gguf",
    );
  });
});
