import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { Pcm16MonoResampler } from "../../../agent/pcm16-resampler.js";
import { decodePcm16AudioInput, pcm16leToFloat32 } from "../../audio.js";
import type { StreamingTranscriptionSession, TranscriptionResult } from "../../speech-provider.js";
import {
  getTinyAsrModel,
  type TinyAsrId,
  type TinyAsrModel,
  tinyAsrWasmHash,
} from "./tinyasr-model.js";

const rate = 16000;
const words = z.array(z.object({ text: z.string() })).default([]);
const events = z.array(z.object({ type: z.string(), words, open: words, tail: words }));

// The pinned single-threaded module exports the C ABI from include/{tinyasr,tinylid}.h.
interface TinyExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  tinyasr_alloc: (size: number) => number;
  tinyasr_dealloc: (ptr: number, size: number) => void;
  tinyasr_load: (
    model: number,
    len: number,
    vad: number,
    vadLen: number,
    error: number,
    size: number,
  ) => number;
  tinyasr_free: (ptr: number) => void;
  tinyasr_session_new: (
    model: number,
    lang: number,
    clock: number,
    beam: number,
    lowCpu: number,
    error: number,
    size: number,
  ) => number;
  tinyasr_session_push: (session: number, pcm: number, len: number) => number;
  tinyasr_session_finish: (session: number) => number;
  tinyasr_session_free: (session: number) => void;
  tinylid_load: (data: number, size: number) => number;
  tinylid_set_vad: (lid: number, data: number, size: number) => number;
  tinylid_detect: (
    lid: number,
    pcm: number,
    len: number,
    candidates: number,
    out: number,
    size: number,
    prob: number,
  ) => number;
  tinylid_free: (lid: number) => void;
}

export class TinyAsr {
  private readonly wasm: TinyExports;
  private readonly spec: TinyAsrModel;
  private readonly model: number;
  private readonly lid: number;

  static async load(dir: string, id: TinyAsrId) {
    const spec = getTinyAsrModel(id);
    const read = (name: string) => readFile(path.join(dir, name));
    const [code, weights, vad, lid] = await Promise.all([
      read("tinyasr.wasm"),
      read(spec.weights),
      read("silero_vad.onnx"),
      spec.codes.length > 1 ? read("tinylid.bin") : undefined,
    ]);
    return new TinyAsr(spec, code, weights, vad, lid);
  }

  private constructor(
    spec: TinyAsrModel,
    code: Uint8Array<ArrayBuffer>,
    weights: Uint8Array,
    vadData: Uint8Array,
    lidData: Uint8Array | undefined,
  ) {
    this.spec = spec;
    const hash = createHash("sha256").update(code).digest("hex");
    // The original multilingual bundle shipped with the v10 runtime and identical weights.
    const previous =
      spec.id === "tinyasr-en-ru-uk" &&
      hash === "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7";
    if (hash !== tinyAsrWasmHash && !previous)
      throw new Error("Invalid TinyASR runtime. Download the model again.");
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    this.wasm = new WebAssembly.Instance(new WebAssembly.Module(code), {
      env: { now: () => performance.now() / 1000 },
    }).exports as TinyExports;
    const w = this.wasm;
    this.lid = lidData ? this.withBytes(lidData, (data, len) => w.tinylid_load(data, len)) : 0;
    if (lidData && !this.lid) throw new Error("Cannot load TinyLID");
    this.model = this.withBytes(vadData, (vad, vadLen) => {
      if (this.lid && w.tinylid_set_vad(this.lid, vad, vadLen) !== 0)
        throw new Error("Cannot load TinyLID VAD");
      return this.withBytes(weights, (data, len) =>
        this.checked((err, n) => w.tinyasr_load(data, len, vad, vadLen, err, n)),
      );
    });
  }

  private withBytes<T>(bytes: Uint8Array, fn: (ptr: number, size: number) => T): T {
    const w = this.wasm;
    const ptr = w.tinyasr_alloc(bytes.length);
    if (!ptr) throw new Error("TinyASR allocation failed");
    try {
      // Allocations can grow memory and detach earlier views.
      new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes);
      return fn(ptr, bytes.length);
    } finally {
      w.tinyasr_dealloc(ptr, bytes.length);
    }
  }

  private readString(ptr: number) {
    const bytes = Buffer.from(this.wasm.memory.buffer);
    const end = bytes.indexOf(0, ptr);
    if (!ptr || end < 0) throw new Error("Invalid TinyASR response");
    return bytes.toString("utf8", ptr, end);
  }

  private checked(load: (err: number, size: number) => number) {
    return this.withBytes(Buffer.alloc(512), (err, size) => {
      const result = load(err, size);
      if (!result) throw new Error(this.readString(err) || "TinyASR initialization failed");
      return result;
    });
  }

  free() {
    if (this.lid) this.wasm.tinylid_free(this.lid);
    this.wasm.tinyasr_free(this.model);
  }

  createSession(): StreamingTranscriptionSession {
    const w = this.wasm;
    const emitter = new EventEmitter();
    let session = 0;
    let language = "";
    let segmentId: string = randomUUID();
    let previousSegmentId: string | null = null;
    let pending: Buffer[] = [];
    let bytes = 0;
    let committed: string[] = [];
    let partial: string[] = [];
    let lastPreview = "";
    const reset = () => {
      if (session) w.tinyasr_session_free(session);
      session = 0;
      language = "";
      pending = [];
      bytes = 0;
      committed = [];
      lastPreview = "";
      partial = [];
      segmentId = randomUUID();
    };
    const consume = (ptr: number) => {
      for (const event of events.parse(JSON.parse(this.readString(ptr)))) {
        if (event.type === "replace") {
          committed = event.words.map((word) => word.text);
          partial = [];
        } else if (event.type === "commit") {
          committed.push(...event.words.map((word) => word.text));
          partial = [];
        } else if (event.type === "partial") {
          partial = [...event.open, ...event.tail].map((word) => word.text);
        }
      }
    };
    const start = (ptr: number) => {
      language = this.readString(ptr);
      // Use greedy decoding and low-CPU streaming in the single-threaded worker.
      session = this.checked((err, n) => w.tinyasr_session_new(this.model, ptr, 0, 1, 1, err, n));
    };
    const detect = (data: number, length: number) => {
      const candidates = Buffer.from(this.spec.codes.join(",") + "\0");
      if (!this.lid) return this.withBytes(candidates, start);
      this.withBytes(candidates, (list) =>
        this.withBytes(Buffer.alloc(32), (out, size) => {
          const status = w.tinylid_detect(this.lid, data, length, list, out, size, 0);
          if (status < 0) throw new Error("TinyLID detection failed");
          if (status === 0) return;
          start(out);
        }),
      );
    };
    const push = (chunk: Buffer) => {
      const pcm = pcm16leToFloat32(chunk);
      this.withBytes(new Uint8Array(pcm.buffer), (data) => {
        if (!session) {
          detect(data, pcm.length);
        }
        if (session) consume(w.tinyasr_session_push(session, data, pcm.length));
      });
    };
    const flush = () => {
      if (!bytes) return;
      push(Buffer.concat(pending, bytes));
      pending = [];
      bytes = 0;
    };
    const needsDetection = Boolean(this.lid);
    return {
      requiredSampleRate: rate,
      async connect() {},
      appendPcm16(chunk) {
        try {
          // TinyLID needs a speech prefix. Replay it once, then stream in the chosen language.
          if (!chunk.length) return;
          if (!session && needsDetection) {
            pending.push(chunk);
            bytes += chunk.length;
            if (bytes < rate * 2 * 2) return;
            flush();
          } else push(chunk);
          const preview = [...committed, ...partial].join(" ");
          if (preview !== lastPreview) {
            lastPreview = preview;
            emitter.emit("transcript", {
              segmentId,
              transcript: preview,
              language,
              isFinal: false,
            });
          }
        } catch (error) {
          reset();
          emitter.emit("error", error);
        }
      },
      commit() {
        try {
          emitter.emit("committed", { segmentId, previousSegmentId });
          flush();
          if (session) consume(w.tinyasr_session_finish(session));
          const transcript = committed.join(" ").trim();
          emitter.emit("transcript", {
            segmentId,
            transcript,
            isFinal: true,
            language: language || undefined,
            isLowConfidence: !transcript,
          });
          previousSegmentId = segmentId;
        } catch (error) {
          emitter.emit("error", error);
        } finally {
          reset();
        }
      },
      clear: reset,
      close() {
        reset();
        emitter.removeAllListeners();
      },
      on(event: string, handler: (payload: never) => void) {
        emitter.on(event, handler as (...args: unknown[]) => void);
      },
    };
  }

  async transcribeAudio(audio: Buffer, format: string): Promise<TranscriptionResult> {
    const { pcm16, sampleRate } = decodePcm16AudioInput(audio, format, rate);
    const input =
      sampleRate === rate
        ? pcm16
        : new Pcm16MonoResampler({ inputRate: sampleRate, outputRate: rate }).processChunk(pcm16);
    const session = this.createSession();
    await session.connect();
    try {
      let result: TranscriptionResult = { text: "", isLowConfidence: true };
      session.on("error", (err) => {
        throw err;
      });
      session.on("transcript", (event) => {
        if (event.isFinal)
          result = {
            text: event.transcript,
            language: event.language,
            isLowConfidence: event.isLowConfidence,
          };
      });
      for (let offset = 0; offset < input.length; offset += rate)
        session.appendPcm16(input.subarray(offset, offset + rate));
      session.commit();
      return result;
    } finally {
      session.close();
    }
  }
}
