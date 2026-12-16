import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { sha256Bytes, sha256Hex, toHex } from "./sha256";

const hex = (text: string) => toHex(sha256Bytes(new TextEncoder().encode(text)));

describe("sha256Bytes", () => {
  // FIPS 180-4 examples (NIST CSRC "Example Algorithms", SHA-256).
  test("matches the NIST test vectors", () => {
    expect(hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    expect(
      hex(
        "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
      ),
    ).toBe("cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1");
    expect(hex("a".repeat(1_000_000))).toBe(
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    );
  });

  test("matches node:crypto across padding boundaries and multi-byte text", () => {
    for (const length of [1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000]) {
      for (const unit of ["x", "é", "✓", "😀"]) {
        const text = unit.repeat(length);
        expect(hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
      }
    }
  });
});

describe("sha256Hex", () => {
  test("gives the same digest with and without Web Crypto", async () => {
    const text = "plugin bundle ✓ 😀\n".repeat(5_000);
    const expected = createHash("sha256").update(text, "utf8").digest("hex");
    expect(await sha256Hex(text)).toBe(expected);
    const subtle = Object.getOwnPropertyDescriptor(globalThis.crypto, "subtle");
    Object.defineProperty(globalThis.crypto, "subtle", { value: undefined, configurable: true });
    try {
      expect(await sha256Hex(text)).toBe(expected);
    } finally {
      if (subtle) Object.defineProperty(globalThis.crypto, "subtle", subtle);
      else delete (globalThis.crypto as { subtle?: unknown }).subtle;
    }
  });
});
