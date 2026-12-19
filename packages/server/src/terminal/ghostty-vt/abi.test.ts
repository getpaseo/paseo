import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readAbi } from "./internal/abi.js";
import { loadGhosttyVtModule } from "./index.js";

const moduleDirectory = fileURLToPath(new URL(".", import.meta.url));
const pin = JSON.parse(fs.readFileSync(`${moduleDirectory}VERSION`, "utf8")) as {
  version: string;
  sha256: string;
};

function runScript(script: string, ...args: string[]) {
  return spawnSync(process.execPath, [`${moduleDirectory}scripts/${script}`, ...args], {
    encoding: "utf8",
  });
}

describe("libghostty-vt provenance", () => {
  it("ships the pinned upstream release byte for byte", () => {
    const wasm = fs.readFileSync(`${moduleDirectory}wasm/ghostty-vt.wasm`);
    expect(crypto.createHash("sha256").update(wasm).digest("hex")).toBe(pin.sha256);
    expect(runScript("fetch-official-wasm.mjs", "--verify").status).toBe(0);
  });

  it("reports the pinned version", async () => {
    expect((await loadGhosttyVtModule()).version).toBe(pin.version);
  });

  it("ships a callback trampoline the build script reproduces exactly", () => {
    const result = runScript("build-callbacks-wasm.mjs", "--check");
    expect(result.status, result.stderr).toBe(0);
  });

  it("imports nothing, so one binary runs on every platform and runtime", () => {
    const module = new WebAssembly.Module(
      fs.readFileSync(`${moduleDirectory}wasm/ghostty-vt.wasm`),
    );
    expect(WebAssembly.Module.imports(module)).toEqual([]);
  });
});

describe("libghostty-vt ABI", () => {
  it("reads struct layouts from the binary", () => {
    const module = new WebAssembly.Module(
      fs.readFileSync(`${moduleDirectory}wasm/ghostty-vt.wasm`),
    );
    const instance = new WebAssembly.Instance(module, {});
    const exports = instance.exports as unknown as {
      memory: WebAssembly.Memory;
      ghostty_type_json(): number;
    };
    const bytes = new Uint8Array(exports.memory.buffer);
    const start = exports.ghostty_type_json();
    let end = start;
    while (bytes[end] !== 0) {
      end += 1;
    }
    const abi = readAbi(JSON.parse(new TextDecoder().decode(bytes.subarray(start, end))));

    expect(abi.version).toBe(pin.version);
    expect(abi.layout.point).toEqual({ size: 24, tag: 0, x: 8, y: 12 });
    expect(abi.layout.selection).toEqual({ size: 20, start: 0, end: 8, rectangle: 16 });
    expect(abi.layout.gridRefSize).toBe(8);
    expect(abi.layout.rgb).toEqual({ size: 3, red: 0, green: 1, blue: 2 });
    expect(abi.layout.modeConfig).toEqual({ size: 4, mode: 0, value: 2 });
    expect(abi.layout.deviceAttributes.size).toBe(148);
    expect(abi.layout.unknownSequence.oscContentLen).toBeGreaterThan(
      abi.layout.unknownSequence.oscContentPtr,
    );
    expect(abi.pointTagScreen).toBe(2);
    expect(abi.screen).toEqual({ PRIMARY: 0, ALTERNATE: 1 });
  });
});
