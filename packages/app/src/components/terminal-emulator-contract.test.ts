import path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const APP = path.resolve(import.meta.dirname, "../..");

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
  return ts
    .createProgram([path.join(APP, entry)], config.options)
    .getSourceFiles()
    .map((file) => path.resolve(file.fileName));
}

test("the terminal emulator contract never reaches xterm or the xterm runtime", () => {
  const files = typeDependencies("src/components/terminal-emulator-contract.ts");

  // Proves relative and aliased imports resolved, so the checks below are not vacuous.
  expect(files).toContain(path.join(APP, "src/utils/terminal-keys.ts"));
  expect(files).toContain(path.join(APP, "src/assistant-file-links/index.ts"));
  expect(files.filter((file) => file.includes(`${path.sep}@xterm${path.sep}`))).toEqual([]);
  expect(files).not.toContain(path.join(APP, "src/terminal/runtime/terminal-emulator-runtime.ts"));
}, 60_000);
