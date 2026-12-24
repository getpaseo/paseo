import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requiresInsideFunctions, transformWithMetro } from "./transform-harness";

const APP_DIR = path.resolve(import.meta.dirname, "..");
const RELAY_DIR = path.resolve(APP_DIR, "../relay");
const requireFromRelay = createRequire(path.join(RELAY_DIR, "package.json"));
const CIPHER_STATE = path.join(RELAY_DIR, "src/noise/cipher-state.ts");

describe("mobile and web Metro inline requires", () => {
  it("binds @noble imports once per module and still inlines requires elsewhere", async () => {
    const modules = await transformWithMetro({
      configPath: path.join(APP_DIR, "metro.config.cjs"),
      platform: "android",
      entries: [
        CIPHER_STATE,
        requireFromRelay.resolve("@noble/curves/ed25519.js"),
        requireFromRelay.resolve("@noble/hashes/sha2.js"),
        requireFromRelay.resolve("@noble/hashes/hmac.js"),
      ],
    });

    const noble = Array.from(modules).filter(([file]) => file.includes("@noble"));
    expect(noble.map(([file]) => file)).toContain(
      requireFromRelay.resolve("@noble/ciphers/chacha.js"),
    );
    const perCallRequires = noble
      .map(([file, code]) => [file.split("@noble")[1], requiresInsideFunctions(code)] as const)
      .filter(([, functions]) => functions.length > 0);
    expect(Object.fromEntries(perCallRequires)).toEqual({});

    expect(requiresInsideFunctions(modules.get(CIPHER_STATE)!)).not.toEqual([]);
  }, 120_000);
});
