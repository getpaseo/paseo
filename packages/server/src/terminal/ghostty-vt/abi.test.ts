import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { describeGhosttyModule } from "./internal/runtime.js";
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
    const abi = describeGhosttyModule(module);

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
    expect(abi.option.PROGRAM_STATUS).toBeGreaterThanOrEqual(0);
    expect(abi.programStatusState).toEqual({
      IDLE: 0,
      WORKING: 1,
      DONE: 2,
      BLOCKED: 3,
      ERROR: 4,
      CLEAR: 5,
    });
    expect(abi.programStatusKind).toEqual({
      NONE: 0,
      PERMISSION: 1,
      QUESTION: 2,
      AUTH: 3,
    });
    expect(abi.layout.programStatus.size).toBe(44);
    expect(abi.layout.programStatus.state).toBe(0);
    expect(abi.layout.programStatus.kind).toBe(4);
    expect(abi.layout.programStatus.progress).toBe(8);
    expect(abi.layout.programStatus.id).toEqual({ ptr: 12, len: 16 });
    expect(abi.layout.programStatus.app).toEqual({ ptr: 20, len: 24 });
    expect(abi.layout.programStatus.title).toEqual({ ptr: 28, len: 32 });
    expect(abi.layout.programStatus.message).toEqual({ ptr: 36, len: 40 });
  });
});
