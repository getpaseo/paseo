import { describe, expect, it } from "vitest";
import { formatDaemonKeyFingerprint } from "./daemon-key-fingerprint";

describe("formatDaemonKeyFingerprint", () => {
  it.each([
    ["a short key whole", "pk_saved_key", "pksa vedk ey"],
    ["a 16-character key whole", "abcdefgh12345678", "abcd efgh 1234 5678"],
    ["both ends of a long key", "abcd+efgh/ijkl-mnop_qrst=", "abcd efgh … mnop qrst"],
  ])("shows %s", (_case, key, fingerprint) => {
    expect(formatDaemonKeyFingerprint(key)).toBe(fingerprint);
  });
});
