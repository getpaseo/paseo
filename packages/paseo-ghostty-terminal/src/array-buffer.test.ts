import { describe, expect, it } from "vitest";
import { toExactArrayBuffer } from "./array-buffer";

describe("toExactArrayBuffer", () => {
  it("hands over the buffer of a view that covers all of it", () => {
    const bytes = new Uint8Array([1, 2, 3]);

    expect(toExactArrayBuffer(bytes)).toBe(bytes.buffer);
  });

  it("copies only the bytes a subarray views", () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);

    const buffer = toExactArrayBuffer(bytes.subarray(1, 4));

    expect(new Uint8Array(buffer)).toEqual(new Uint8Array([2, 3, 4]));
  });

  it("copies a view that stops short of the end", () => {
    const bytes = new Uint8Array([1, 2, 3]);

    expect(new Uint8Array(toExactArrayBuffer(bytes.subarray(0, 2)))).toEqual(
      new Uint8Array([1, 2]),
    );
  });

  it("copies a Node buffer out of its pool", () => {
    const pooled = Buffer.from("hi");

    expect(new TextDecoder().decode(toExactArrayBuffer(pooled))).toBe("hi");
  });
});
