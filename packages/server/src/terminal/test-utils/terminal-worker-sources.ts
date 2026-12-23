import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

// A built bundle directory and a node-pty package shaped like the real ones.
export function makeTerminalWorkerSources({
  makeDir,
  bundleSource = "export {};\n",
  ghosttyVtWasm = "vt wasm",
}: {
  /** Creates a temporary directory the caller cleans up. */
  makeDir: (prefix: string) => string;
  bundleSource?: string;
  ghosttyVtWasm?: string;
}): {
  bundleDirectory: string;
  nodePtyDirectory: string;
} {
  const bundleDirectory = makeDir("tw-bundle-");
  writeFileSync(path.join(bundleDirectory, "terminal-worker.mjs"), bundleSource);
  mkdirSync(path.join(bundleDirectory, "shell-integration", "zsh"), { recursive: true });
  writeFileSync(path.join(bundleDirectory, "shell-integration", "zsh", ".zshenv"), "# zsh\n");
  mkdirSync(path.join(bundleDirectory, "wasm"));
  writeFileSync(path.join(bundleDirectory, "wasm", "ghostty-vt.wasm"), ghosttyVtWasm);
  writeFileSync(path.join(bundleDirectory, "wasm", "ghostty-callbacks.wasm"), "callbacks wasm");
  const nodePtyDirectory = makeDir("tw-node-pty-");
  writeFileSync(path.join(nodePtyDirectory, "package.json"), '{"version":"1.2.3"}\n');
  mkdirSync(path.join(nodePtyDirectory, "lib"));
  writeFileSync(path.join(nodePtyDirectory, "lib", "index.js"), "module.exports = {};\n");
  const native = path.join(nodePtyDirectory, "prebuilds", `${process.platform}-${process.arch}`);
  mkdirSync(native, { recursive: true });
  writeFileSync(path.join(native, "pty.node"), "native");
  writeFileSync(path.join(native, "spawn-helper"), "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(path.join(native, "spawn-helper"), 0o755);
  // Another platform's build is not copied.
  mkdirSync(path.join(nodePtyDirectory, "prebuilds", "other-platform"));
  return { bundleDirectory, nodePtyDirectory };
}
