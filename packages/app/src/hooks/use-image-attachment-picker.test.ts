import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const HOOK_FILE = path.join(import.meta.dirname, "use-image-attachment-picker.ts");
const GPUI_ADAPTER_FILE = path.join(import.meta.dirname, "../../gpui/adapters/image-picker.js");

/** Type references such as `ImagePicker.ImagePickerResult` parse as qualified names, so they are left out. */
function runtimeMembersRead(namespace: string, file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const members = new Set<string>();
  function visit(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(source) === namespace) {
      members.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...members];
}

function exportedNames(file: string): string[] {
  const program = ts.createProgram([file], { allowJs: true, noLib: true, noResolve: true });
  const source = program.getSourceFile(file);
  const checker = program.getTypeChecker();
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol) throw new Error(`${file} is not a module`);
  return checker.getExportsOfModule(moduleSymbol).map((symbol) => symbol.name);
}

// The GPUI desktop app swaps expo-image-picker for this adapter when it bundles, so typecheck never
// compares the two. The composer calls the hook on every render, and a missing member crashes it.
it("reads only expo-image-picker members that the GPUI adapter exports", () => {
  const used = runtimeMembersRead("ImagePicker", HOOK_FILE);
  const provided = exportedNames(GPUI_ADAPTER_FILE);

  expect(used).toContain("launchImageLibraryAsync");
  expect(used.filter((name) => !provided.includes(name))).toEqual([]);
});
