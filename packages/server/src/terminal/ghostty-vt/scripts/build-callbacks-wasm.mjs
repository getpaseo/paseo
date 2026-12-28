#!/usr/bin/env node
// Emits ../wasm/ghostty-callbacks.wasm byte for byte, with no toolchain.
//
// libghostty-vt takes C function pointers for its callbacks. On wasm32 a function
// pointer is an index into the instance's `__indirect_function_table`, and the entry
// must be a real WASM function, not a JS function. This module exports one WASM
// function per callback, each with the exact C signature, that forwards to a single
// imported JS function: env.cb(kind, a, b, c) -> i32.
//
//   kind 0  write_pty(terminal, userdata, data, len)
//   kind 1  title_changed(terminal, userdata)
//   kind 2  unknown_sequence(terminal, userdata, sequence)
//   kind 3  device_attributes(terminal, userdata, out) -> bool
//   kind 4  color_scheme(terminal, userdata, out) -> bool
//   kind 5  reset(terminal, userdata)
//   kind 6  program_status(terminal, userdata, status)
//
// `--check` verifies the committed file is exactly what this script emits.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const I32 = 0x7f;
const OP = { localGet: 0x20, i32Const: 0x41, call: 0x10, drop: 0x1a, end: 0x0b };

const bytes = (...values) => values;
const vec = (items) => [items.length, ...items.flat()];
const section = (id, content) => [id, content.length, ...content];
const name = (text) => [text.length, ...Buffer.from(text, "ascii")];
const funcType = (params, results) => [
  0x60,
  ...vec(params.map((p) => [p])),
  ...vec(results.map((r) => [r])),
];

// Imported cb is function 0; the exported callbacks are functions 1..7.
const CB = 0;
const types = [
  funcType([I32, I32, I32, I32], [I32]), // 0: env.cb
  funcType([I32, I32, I32, I32], []), // 1: write_pty
  funcType([I32, I32], []), // 2: title_changed, reset
  funcType([I32, I32, I32], []), // 3: unknown_sequence, program_status
  funcType([I32, I32, I32], [I32]), // 4: device_attributes, color_scheme
];

// Type index, which parameters to forward as (a, b, c), and whether cb's result is returned.
// A callback's kind is its position in this list, which is also its position in the export
// section; the runtime reads the same order back from the binary.
const callbacks = [
  { export: "write_pty", type: 1, args: [2, 3, null], returns: false },
  { export: "title_changed", type: 2, args: [null, null, null], returns: false },
  { export: "unknown_sequence", type: 3, args: [2, null, null], returns: false },
  { export: "device_attributes", type: 4, args: [2, null, null], returns: true },
  { export: "color_scheme", type: 4, args: [2, null, null], returns: true },
  { export: "reset", type: 2, args: [null, null, null], returns: false },
  { export: "program_status", type: 3, args: [2, null, null], returns: false },
];

function body({ args, returns }, kind) {
  const instructions = [OP.i32Const, kind];
  for (const param of args) {
    instructions.push(...(param === null ? [OP.i32Const, 0] : [OP.localGet, param]));
  }
  instructions.push(OP.call, CB);
  if (!returns) {
    instructions.push(OP.drop);
  }
  instructions.push(OP.end);
  const fn = [0, ...instructions]; // zero local declarations
  return [fn.length, ...fn];
}

export function buildCallbacksWasm() {
  return Uint8Array.from([
    ...bytes(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00),
    ...section(1, vec(types)),
    ...section(2, vec([[...name("env"), ...name("cb"), 0x00, 0]])),
    ...section(3, vec(callbacks.map((c) => [c.type]))),
    ...section(7, vec(callbacks.map((c, i) => [...name(c.export), 0x00, i + 1]))),
    ...section(10, vec(callbacks.map((callback, kind) => body(callback, kind)))),
  ]);
}

const target = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "wasm",
  "ghostty-callbacks.wasm",
);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const built = Buffer.from(buildCallbacksWasm());
  if (process.argv.includes("--check")) {
    if (!built.equals(await fs.readFile(target))) {
      console.error("ghostty-callbacks.wasm is stale; run build-callbacks-wasm.mjs");
      process.exit(1);
    }
    console.log(`ghostty-callbacks.wasm is reproducible (${built.length} bytes)`);
  } else {
    await fs.writeFile(target, built);
    console.log(`wrote ${target} (${built.length} bytes)`);
  }
}
