import { describe, expect, it } from "vitest";
import {
  ProviderStreamLimitError,
  createBoundedNdJsonStream,
  parseOversizedJsonRpcResponseId,
} from "./provider-line-reader.js";

describe("parseOversizedJsonRpcResponseId", () => {
  it("extracts numeric and string request ids from response heads", () => {
    expect(parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","id":7,"result":')).toBe(7);
    expect(parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","id":"req-1","error":')).toBe("req-1");
    expect(parseOversizedJsonRpcResponseId('{"id":42,"result":')).toBe(42);
    expect(parseOversizedJsonRpcResponseId('{"id":42,"jsonrpc":"2.0","result":')).toBe(42);
  });

  it("returns null for notifications, server requests, and null ids", () => {
    expect(
      parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","method":"session/update"'),
    ).toBeNull();
    expect(
      parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","id":1,"method":"fs/read_text_file"'),
    ).toBeNull();
    expect(parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","id":null,"error":')).toBeNull();
  });
});

describe("createBoundedNdJsonStream", () => {
  it("decodes split UTF-8 chunks, CRLF, and trailing line without newline", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const stream = createBoundedNdJsonStream<Record<string, unknown>>(
      output.writable as never,
      input.readable as never,
    );
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    const first = Buffer.from('{"text":"é🙂"}\r\n', "utf8");
    const split = first.indexOf(Buffer.from("🙂")) + 1;
    await writer.write(first.subarray(0, split));
    await writer.write(first.subarray(split));
    await writer.write(Buffer.from('{"tail":true}', "utf8"));
    await writer.close();

    expect((await reader.read()).value).toEqual({ text: "é🙂" });
    expect((await reader.read()).value).toEqual({ tail: true });
    expect((await reader.read()).done).toBe(true);
    reader.releaseLock();
  });

  it("synthesizes a JSON-RPC error response for oversized response lines and continues", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const stream = createBoundedNdJsonStream<Record<string, unknown>>(
      output.writable as never,
      input.readable as never,
      { limitBytes: 128 },
    );
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    await writer.write(Buffer.from(`{"jsonrpc":"2.0","id":3,"result":"${"x".repeat(256)}"}\n`));
    await writer.write(Buffer.from('{"jsonrpc":"2.0","id":4,"result":{"ok":true}}\n'));
    await writer.close();

    expect((await reader.read()).value).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: {
        code: -32603,
        message: expect.stringContaining("Start a new thread or reduce the provider response size"),
      },
    });
    expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 4, result: { ok: true } });
    reader.releaseLock();
  });

  it("errors the stream on oversized non-response lines", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const limitErrors: ProviderStreamLimitError[] = [];
    const stream = createBoundedNdJsonStream<Record<string, unknown>>(
      output.writable as never,
      input.readable as never,
      {
        limitBytes: 128,
        onStreamLimit: (error) => limitErrors.push(error),
      },
    );
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    await writer
      .write(
        Buffer.from(`{"jsonrpc":"2.0","method":"session/update","params":"${"x".repeat(256)}"}\n`),
      )
      .catch(() => undefined);

    await expect(reader.read()).rejects.toBeInstanceOf(ProviderStreamLimitError);
    expect(limitErrors).toHaveLength(1);
    reader.releaseLock();
  });

  it("closes readable cleanly instead of erroring on underlying read errors when closeOnStreamLimit is enabled", async () => {
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("Premature close"));
      },
    });
    const stream = createBoundedNdJsonStream<Record<string, unknown>>(
      output.writable as never,
      input as never,
      { closeOnStreamLimit: true },
    );
    const reader = stream.readable.getReader();

    await expect(reader.read()).resolves.toEqual({ value: undefined, done: true });
    reader.releaseLock();
  });
});
