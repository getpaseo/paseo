// libghostty-vt (official, unpatched, pinned in ./VERSION) as a VT terminal.
//
// This directory is self-contained: it imports nothing from the rest of the server so
// it can become a shared package when a second consumer needs it.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeGhosttyModule } from "./internal/runtime.js";
import { GhosttyVtTerminal, type GhosttyVtTerminalOptions } from "./internal/terminal.js";

export type {
  GhosttyVtCallbacks,
  GhosttyVtPalette,
  GhosttyVtPlainRange,
  GhosttyVtProgramStatus,
  GhosttyVtProgramStatusKind,
  GhosttyVtProgramStatusState,
  GhosttyVtReplayOptions,
  GhosttyVtRgb,
  GhosttyVtTerminalOptions,
} from "./internal/terminal.js";
export type { GhosttyVtTerminal } from "./internal/terminal.js";

export interface GhosttyVtModuleSource {
  /**
   * Directory holding ghostty-vt.wasm and ghostty-callbacks.wasm. Defaults to `./wasm`
   * beside this file; a bundled build passes the directory it copied the assets to.
   */
  wasmDirectory?: string | URL;
  /** Binaries to use instead of reading the files, e.g. when the host embeds them. */
  vtWasm?: BufferSource;
  callbacksWasm?: BufferSource;
}

export interface GhosttyVtModule {
  /** The libghostty-vt version of the loaded binary, e.g. "1.1.0". */
  readonly version: string;
  /** Creates a terminal with its own WebAssembly instance and linear memory. */
  createTerminal(options: GhosttyVtTerminalOptions): GhosttyVtTerminal;
}

/** Compiles the WASM once; every terminal created from the result instantiates it. */
export async function loadGhosttyVtModule(
  source: GhosttyVtModuleSource = {},
): Promise<GhosttyVtModule> {
  const directory = toPath(source.wasmDirectory ?? new URL("./wasm/", import.meta.url));
  const [vtWasm, callbacksWasm] = await Promise.all([
    source.vtWasm ?? readAsset(directory, "ghostty-vt.wasm"),
    source.callbacksWasm ?? readAsset(directory, "ghostty-callbacks.wasm"),
  ]);
  const [vt, callbacks] = await Promise.all([
    WebAssembly.compile(vtWasm),
    WebAssembly.compile(callbacksWasm),
  ]);
  const modules = { vt, callbacks, abi: describeGhosttyModule(vt) };
  return {
    version: modules.abi.version,
    createTerminal: (options) => new GhosttyVtTerminal(modules, options),
  };
}

function toPath(directory: string | URL): string {
  return directory instanceof URL ? fileURLToPath(directory) : directory;
}

async function readAsset(directory: string, name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await fs.readFile(path.join(directory, name)));
}
