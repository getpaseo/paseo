import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { decodeOfferFragmentPayload } from "@getpaseo/protocol/connection-offer";

// GPUI's V8 runtime has no atob or btoa. Remove them, load the adapter, and
// compare it with the platform's own implementation.
const nativeAtob = globalThis.atob;
const nativeBtoa = globalThis.btoa;

beforeEach(async () => {
  vi.resetModules();
  Reflect.deleteProperty(globalThis, "atob");
  Reflect.deleteProperty(globalThis, "btoa");
  await import("./web-globals");
});

afterEach(() => {
  globalThis.atob = nativeAtob;
  globalThis.btoa = nativeBtoa;
});

test("pairing links decode where the runtime has no atob", () => {
  const offer = {
    v: 2,
    serverId: "srv_1",
    daemonPublicKeyB64: "a2V5",
    relay: { endpoint: "relay.paseo.sh:443" },
  };
  const encoded = Buffer.from(JSON.stringify(offer)).toString("base64url");
  expect(globalThis.atob).not.toBe(nativeAtob);
  expect(decodeOfferFragmentPayload(encoded)).toEqual(offer);
});

test.each(["", "AA==", "AA", "AAA=", "  QU JD\nRA== ", "+/+/", "w6k=", "SGVsbG8gd29ybGQ"])(
  "atob decodes %j as the platform does",
  (input) => {
    expect(globalThis.atob(input)).toBe(nativeAtob(input));
  },
);

test.each(["A", "AAAAA", "A===", "AA=A", "A*==", "-_-_", "é"])(
  "atob rejects %j as the platform does",
  (input) => {
    expect(() => nativeAtob(input)).toThrow();
    expect(() => globalThis.atob(input)).toThrow(
      expect.objectContaining({ name: "InvalidCharacterError" }),
    );
  },
);

test.each(["", "Hello, world", "ÿ\u0000\u0080", "a"])(
  "btoa encodes %j as the platform does",
  (input) => {
    expect(globalThis.btoa(input)).toBe(nativeBtoa(input));
  },
);

test("btoa rejects characters outside Latin1", () => {
  expect(() => globalThis.btoa("Ā")).toThrow(
    expect.objectContaining({ name: "InvalidCharacterError" }),
  );
});
