import { measureMainThreadWork } from "../../../test-utils/main-thread-work.js";
import { describe, expect, it } from "vitest";
import {
  isCanonicalBase64,
  JsonlFrameDecoder,
  type JsonlFrameProblem,
} from "./jsonl-frame-decoder.js";

function referenceIsCanonicalBase64(data: string): boolean {
  return Buffer.from(data, "base64").toString("base64") === data;
}

function decoderHarness() {
  const frames: Record<string, unknown>[] = [];
  const problems: JsonlFrameProblem[] = [];
  return {
    frames,
    problems,
    decoder: new JsonlFrameDecoder({
      frame: (frame) => frames.push(frame),
      problem: (problem) => problems.push(problem),
    }),
  };
}

function chunkFrames(frame: Record<string, unknown>, chunkSize: number, chunkId = "catalog") {
  const payload = Buffer.from(JSON.stringify(frame));
  const count = Math.ceil(payload.byteLength / chunkSize);
  return Array.from({ length: count }, (_, index) => ({
    type: "rpc_chunk",
    chunkId,
    index,
    count,
    byteLength: payload.byteLength,
    data: payload.subarray(index * chunkSize, (index + 1) * chunkSize).toString("base64"),
  }));
}

describe("isCanonicalBase64", () => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  it("matches Buffer round-trip for empty and valid encoded payloads across all lengths", () => {
    expect(isCanonicalBase64("")).toBe(referenceIsCanonicalBase64(""));
    expect(isCanonicalBase64("")).toBe(true);

    for (let byteLength = 0; byteLength <= 64; byteLength++) {
      const buf = Buffer.alloc(byteLength);
      for (let i = 0; i < byteLength; i++) {
        buf[i] = (i * 37 + 11) & 0xff;
      }
      const encoded = buf.toString("base64");
      expect(isCanonicalBase64(encoded)).toBe(true);
      expect(isCanonicalBase64(encoded)).toBe(referenceIsCanonicalBase64(encoded));
    }
  });

  it("matches Buffer round-trip for all 64 trailing-bit combinations with '=' and '==' padding", () => {
    for (let i = 0; i < alphabet.length; i++) {
      const ch = alphabet[i]!;
      const doublePad = `A${ch}==`;
      const singlePad = `AA${ch}=`;
      expect(isCanonicalBase64(doublePad)).toBe(referenceIsCanonicalBase64(doublePad));
      expect(isCanonicalBase64(singlePad)).toBe(referenceIsCanonicalBase64(singlePad));
      // Also test multi-quantum strings that exercise the unrolled loop before the padded tail.
      const longDoublePad = `AAAA////A${ch}==`;
      const longSinglePad = `AAAA////AA${ch}=`;
      expect(isCanonicalBase64(longDoublePad)).toBe(referenceIsCanonicalBase64(longDoublePad));
      expect(isCanonicalBase64(longSinglePad)).toBe(referenceIsCanonicalBase64(longSinglePad));
    }
  });

  it("matches Buffer round-trip for bad padding, whitespace, invalid ASCII, and non-ASCII chars", () => {
    const cases = [
      "=",
      "==",
      "===",
      "====",
      "A===",
      "AA=A",
      "A=AA",
      "=AAA",
      "AA==AAAA",
      "AAA=AAAA",
      "AAAA====",
      "AAAA===",
      "A",
      "AA",
      "AAA",
      "AAAAA",
      " AAAA",
      "AAAA ",
      "AA AA",
      "AA\nAA",
      "AA\r\nAA",
      "AA\tAA",
      "AAAA\n",
      "AA-A",
      "AA_A",
      "AAAA-_==",
      "éAAA",
      "AAéA",
      "AAAé",
      "🙂AA",
      "\u0080AAA",
      "\u0141AAA",
      "\uD800AAA",
      "\uDFFFAAA",
      "AAAA\u0100AAA",
      "AAAAAAAAéAAA",
      "AAAAAAAAAB==",
      "AAAAAAAAAAB=",
      "AAAAAAAA\nAAA",
    ];
    for (const candidate of cases) {
      expect(isCanonicalBase64(candidate), `candidate=${JSON.stringify(candidate)}`).toBe(
        referenceIsCanonicalBase64(candidate),
      );
      expect(isCanonicalBase64(candidate), `candidate=${JSON.stringify(candidate)}`).toBe(false);
    }
  });

  it("matches Buffer round-trip for every ASCII code point at each quantum position", () => {
    for (let code = 0; code < 128; code++) {
      const ch = String.fromCharCode(code);
      const samples = [`${ch}AAA`, `A${ch}AA`, `AA${ch}A`, `AAA${ch}`, `AAAA${ch}AAA`];
      for (const sample of samples) {
        expect(isCanonicalBase64(sample), `code=${code} sample=${JSON.stringify(sample)}`).toBe(
          referenceIsCanonicalBase64(sample),
        );
      }
    }
  });
});

describe("JsonlFrameDecoder", () => {
  it("publishes ordinary frames across arbitrary stream chunks", () => {
    const { decoder, frames, problems } = decoderHarness();
    decoder.write('{"type":"ready"');
    decoder.write('}\r\n{"type":"notice","value":2}\n');
    expect(frames).toEqual([{ type: "ready" }, { type: "notice", value: 2 }]);
    expect(problems).toEqual([]);
  });

  it("preserves UTF-8 characters split across raw stdout buffers", () => {
    const { decoder, frames, problems } = decoderHarness();
    const bytes = Buffer.from('{"type":"notice","text":"é🙂"}\n');
    const split = bytes.indexOf(Buffer.from("🙂")) + 1;
    decoder.write(bytes.subarray(0, split));
    decoder.write(bytes.subarray(split));
    expect(frames).toEqual([{ type: "notice", text: "é🙂" }]);
    expect(problems).toEqual([]);
  });

  it("reassembles a large ordered v2 frame", () => {
    const { decoder, frames, problems } = decoderHarness();
    const frame = { type: "models", value: "x".repeat(1024 * 1024) };
    for (const chunk of chunkFrames(frame, 256 * 1024)) {
      decoder.write(`${JSON.stringify(chunk)}\n`);
    }
    expect(frames).toEqual([frame]);
    expect(problems).toEqual([]);
  });

  it("reassembles multi-chunk v2 frames with multi-byte UTF-8 split across chunk boundaries", () => {
    const { decoder, frames, problems } = decoderHarness();
    const frame1 = { type: "models", text: "é🙂中".repeat(140_000) };
    const frame2 = { type: "models", text: "αβγδ".repeat(150_000) };
    for (const chunk of chunkFrames(frame1, 256 * 1024, "utf8-1")) {
      decoder.write(`${JSON.stringify(chunk)}\n`);
    }
    for (const chunk of chunkFrames(frame2, 256 * 1024, "utf8-2")) {
      decoder.write(`${JSON.stringify(chunk)}\n`);
    }
    expect(frames).toEqual([frame1, frame2]);
    expect(problems).toEqual([]);
  });

  it("rejects non-canonical and oversized base64 chunks and recovers for the next frame", () => {
    const { decoder, frames, problems } = decoderHarness();
    const validFrame = { type: "models", value: "y".repeat(1024 * 1024) };
    const validChunks = chunkFrames(validFrame, 256 * 1024, "good");

    const invalidDataCases = [
      "AB==", // non-zero trailing bits (==)
      "AAB=", // non-zero trailing bits (=)
      "AA=A", // bad padding placement
      "AA\nAA", // whitespace
      "AA-A", // base64url character
      "A".repeat(Math.ceil((256 * 1024) / 3) * 4), // 349528 unpadded chars -> 262146 bytes > 256 KiB
    ];

    for (const [i, badData] of invalidDataCases.entries()) {
      const badChunk = {
        ...validChunks[0]!,
        chunkId: `bad-${i}`,
        data: badData,
      };
      decoder.write(`${JSON.stringify(badChunk)}\n`);
    }

    for (const chunk of validChunks) {
      decoder.write(`${JSON.stringify(chunk)}\n`);
    }

    expect(problems).toEqual(
      Array.from({ length: invalidDataCases.length }, () => "invalid-base64"),
    );
    expect(frames).toEqual([validFrame]);
  });

  it("reports invalid-chunk-payload on invalid UTF-8 and keeps hoisted decoder clean for later frames", () => {
    const { decoder, frames, problems } = decoderHarness();
    const badPayload = Buffer.alloc(1024 * 1024, 0x20);
    badPayload[0] = 0xff;
    badPayload[1] = 0xfe;
    const chunkSize = 256 * 1024;
    const count = Math.ceil(badPayload.byteLength / chunkSize);
    for (let index = 0; index < count; index++) {
      decoder.write(
        `${JSON.stringify({
          type: "rpc_chunk",
          chunkId: "bad-utf8",
          index,
          count,
          byteLength: badPayload.byteLength,
          data: badPayload.subarray(index * chunkSize, (index + 1) * chunkSize).toString("base64"),
        })}\n`,
      );
    }

    const validFrame = { type: "models", text: "é🙂".repeat(200_000) };
    for (const chunk of chunkFrames(validFrame, chunkSize, "after-bad-utf8")) {
      decoder.write(`${JSON.stringify(chunk)}\n`);
    }

    expect(problems).toEqual(["invalid-chunk-payload"]);
    expect(frames).toEqual([validFrame]);
  });

  it("drops an out-of-order sequence before accepting the next frame", () => {
    const { decoder, frames, problems } = decoderHarness();
    const chunks = chunkFrames({ type: "models", value: "x".repeat(1024 * 1024) }, 256 * 1024);
    decoder.write(`${JSON.stringify(chunks[1])}\n`);
    decoder.write('{"type":"ready"}\n');
    expect(frames).toEqual([{ type: "ready" }]);
    expect(problems).toEqual(["out-of-order-chunk"]);
  });
});

describe("provider line admission", () => {
  it("keeps the loop responsive while accumulating a fragmented provider response", async () => {
    const { decoder, frames, problems } = decoderHarness();
    const part = "x".repeat(512);
    const { blockingMs } = await measureMainThreadWork("fragmented JSONL main-thread work", () => {
      decoder.write('{"type":"notice","text":"');
      // 1 MiB exposes the former rescan of every accumulated prefix.
      for (let index = 0; index < 2048; index++) decoder.write(part);
      decoder.write('"}\n');
    });
    expect(frames).toEqual([{ type: "notice", text: part.repeat(2048) }]);
    expect(problems).toEqual([]);
    expect(blockingMs).toBeLessThan(50);
  });

  it("rejects an unterminated over-cap UTF-8 line and stops accepting frames", () => {
    const frames: Record<string, unknown>[] = [];
    const failures: Array<{ problem: string; detail: unknown }> = [];
    const decoder = new JsonlFrameDecoder({
      frame: (frame) => frames.push(frame),
      problem: (problem, detail) => failures.push({ problem, detail }),
    });
    // 64 MiB of UTF-8, only 32 Mi UTF-16 code units. No newline or JSON parse needed.
    const chunk = "é".repeat(32 * 1024);
    for (let index = 0; index < 1024; index++) decoder.write(chunk);
    expect(failures).toEqual([]);
    decoder.write("é");
    expect(failures).toEqual([
      {
        problem: "line-too-large",
        detail: expect.objectContaining({
          name: "ProviderStreamLimitError",
          code: "PROVIDER_STREAM_LINE_TOO_LARGE",
          limitBytes: 64 * 1024 * 1024,
        }),
      },
    ]);
    decoder.write('\n{"type":"ready"}\n');
    expect(frames).toEqual([]);
    expect(failures).toHaveLength(1);
  });
});
