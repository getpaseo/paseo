import { describe, expect, test } from "vitest";
import { MessageContentStream } from "./message-content-stream.js";

describe("MessageContentStream", () => {
  test("buffers later text behind an active thinking block until thinking ends", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "thinking_start", contentIndex: 0 })).toEqual([]);
    expect(stream.update({ type: "thinking_delta", contentIndex: 0, delta: "plan" })).toEqual([
      { type: "thinking", text: "plan" },
    ]);
    expect(stream.update({ type: "text_start", contentIndex: 1 })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 1, delta: "Answer" })).toEqual([]);
    expect(stream.update({ type: "thinking_delta", contentIndex: 0, delta: " done." })).toEqual([
      { type: "thinking", text: " done." },
    ]);
    expect(stream.update({ type: "thinking_end", contentIndex: 0 })).toEqual([
      { type: "text", text: "Answer" },
    ]);
    expect(stream.update({ type: "text_delta", contentIndex: 1, delta: "!" })).toEqual([
      { type: "text", text: "!" },
    ]);
    expect(stream.update({ type: "text_end", contentIndex: 1 })).toEqual([]);
  });

  test("buffers later thinking behind an active text block until text ends", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "text_start", contentIndex: 0 })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 0, delta: "fail lou" })).toEqual([
      { type: "text", text: "fail lou" },
    ]);
    expect(stream.update({ type: "thinking_start", contentIndex: 1 })).toEqual([]);
    expect(stream.update({ type: "thinking_delta", contentIndex: 1, delta: "All green." })).toEqual(
      [],
    );
    expect(stream.update({ type: "thinking_end", contentIndex: 1 })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 0, delta: "dly" })).toEqual([
      { type: "text", text: "dly" },
    ]);
    expect(stream.update({ type: "text_end", contentIndex: 0 })).toEqual([
      { type: "thinking", text: "All green." },
    ]);
  });

  test("does not block later text behind toolcall events at an earlier index", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "toolcall_start", contentIndex: 0 })).toEqual([]);
    expect(
      stream.update({ type: "toolcall_delta", contentIndex: 0, delta: '{"cmd":"ls"}' }),
    ).toEqual([]);
    expect(stream.update({ type: "text_start", contentIndex: 1 })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 1, delta: "Immediate" })).toEqual([
      { type: "text", text: "Immediate" },
    ]);
  });

  test("flushes all buffered blocks in index order on finish and resets state", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "thinking_start", contentIndex: 0 })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 2, delta: "second" })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 1, delta: "first" })).toEqual([]);

    expect(stream.finish()).toEqual([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ]);
    expect(stream.finish()).toEqual([]);
  });

  test("passes through deltas directly when contentIndex is absent or already completed", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "text_delta", delta: "direct" })).toEqual([
      { type: "text", text: "direct" },
    ]);
    expect(stream.update({ type: "thinking_start", contentIndex: 0 })).toEqual([]);
    expect(stream.update({ type: "thinking_end", contentIndex: 0 })).toEqual([]);
    expect(stream.update({ type: "thinking_delta", contentIndex: 0, delta: "late" })).toEqual([
      { type: "thinking", text: "late" },
    ]);
  });

  test("holds back a placeholder-only text block and drops it before a tool call", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "text_start", contentIndex: 0 })).toEqual([]);
    // The lone "." must not stream live.
    expect(stream.update({ type: "text_delta", contentIndex: 0, delta: "." })).toEqual([]);
    expect(stream.update({ type: "text_end", contentIndex: 0 })).toEqual([]);

    // Agent drops placeholders right before a tool call.
    stream.dropPlaceholders();
    expect(stream.finish()).toEqual([]);
  });

  test("releases a placeholder-only block on finish when no tool call follows", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "text_start", contentIndex: 0 })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 0, delta: "…" })).toEqual([]);
    expect(stream.update({ type: "text_end", contentIndex: 0 })).toEqual([]);

    // Message ended without a tool call: the intentional placeholder is preserved.
    expect(stream.finish()).toEqual([{ type: "text", text: "…" }]);
  });

  test("does not hold back a placeholder block once real prose arrives", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "text_start", contentIndex: 0 })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 0, delta: "." })).toEqual([]);
    // Real prose cancels the placeholder hold and flushes everything.
    expect(stream.update({ type: "text_delta", contentIndex: 0, delta: "备份后再改" })).toEqual([
      { type: "text", text: "." },
      { type: "text", text: "备份后再改" },
    ]);
    expect(stream.update({ type: "text_end", contentIndex: 0 })).toEqual([]);
    stream.dropPlaceholders();
    expect(stream.finish()).toEqual([]);
  });

  test("keeps real narration before a tool call untouched by dropPlaceholders", () => {
    const stream = new MessageContentStream();

    expect(stream.update({ type: "text_start", contentIndex: 0 })).toEqual([]);
    expect(stream.update({ type: "text_delta", contentIndex: 0, delta: "先备份再改" })).toEqual([
      { type: "text", text: "先备份再改" },
    ]);
    expect(stream.update({ type: "text_end", contentIndex: 0 })).toEqual([]);
    stream.dropPlaceholders();
    expect(stream.finish()).toEqual([]);
  });
});
