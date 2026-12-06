import { describe, expect, it } from "vitest";
import { toVaultKey } from "./internal/secure-store-vault";

describe("secure store vault keys", () => {
  it("turns any storage key into a key SecureStore accepts", () => {
    expect(toVaultKey("@paseo:daemon-registry")).toMatch(/^[\w.-]+$/);
    expect(toVaultKey("@paseo:daemon-registry:unreadable")).toMatch(/^[\w.-]+$/);
  });

  it("keeps distinct storage keys distinct", () => {
    const keys = ["a:b", "a_b", "a_003ab", "a.b", "a-b", "ab"];
    expect(new Set(keys.map(toVaultKey)).size).toBe(keys.length);
  });
});
