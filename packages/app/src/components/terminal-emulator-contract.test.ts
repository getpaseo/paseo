import path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const APP = path.resolve(import.meta.dirname, "../..");
const XTERM_PACKAGES = `${path.sep}@xterm${path.sep}`;
const XTERM_RUNTIME = path.join(APP, "src/terminal/runtime/terminal-emulator-runtime.ts");

// Every file TypeScript needs to check `entry`, resolved with the app's own compiler options.
// Type imports count: a type borrowed from an emulator library couples every target to it.
function typeDependencies(entry: string): string[] {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(APP, "tsconfig.json"), undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  });
  if (!config) throw new Error("Cannot read the app tsconfig");
  const root = path.join(APP, entry);
  const program = ts.createProgram([root], config.options);
  // TypeScript drops a missing root without throwing, which would leave nothing to check.
  if (!program.getSourceFile(root)) throw new Error(`Cannot load ${entry}`);
  return program.getSourceFiles().map((file) => path.resolve(file.fileName));
}

function xtermDependencies(entry: string): string[] {
  return typeDependencies(entry).filter(
    (file) => file.includes(XTERM_PACKAGES) || file === XTERM_RUNTIME,
  );
}

test("the terminal emulator contract never reaches xterm or the xterm runtime", () => {
  expect(xtermDependencies("src/components/terminal-emulator-contract.ts")).toEqual([]);
}, 60_000);

// Positive control: an empty result above only counts if the same check can find xterm.
test("the same check finds xterm when a file imports it", () => {
  const found = xtermDependencies("src/components/terminal-emulator-contract.fixtures.ts");

  expect(found).toContain(XTERM_RUNTIME);
  expect(found.some((file) => file.includes(XTERM_PACKAGES))).toBe(true);
}, 60_000);
