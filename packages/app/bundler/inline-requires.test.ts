import path from "node:path";
import { describe, expect, it } from "vitest";
import { transformRelayCrypto } from "./transform-harness";

describe("mobile and web Metro inline requires", () => {
  it("binds @noble imports once per module and still inlines requires elsewhere", async () => {
    const crypto = await transformRelayCrypto({
      configPath: path.resolve(import.meta.dirname, "../metro.config.cjs"),
      platform: "android",
    });

    expect(crypto.nobleModules).toContain("ciphers/chacha.js");
    expect(crypto.noblePerCallRequires).toEqual({});
    expect(crypto.controlPerCallRequires).not.toEqual([]);
  }, 120_000);
});
