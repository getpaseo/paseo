import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import { bySizing, mapLayout } from "@/components/ui/control-sizing";
import { resolveDensity } from "./density";

const SOURCE_ROOT = path.resolve(__dirname, "..");
const BREAKPOINT_KEYS = new Set(["xs", "sm", "md", "lg", "xl"]);
const NON_NATIVE_SUFFIX =
  /\.(?:web|electron|gpui|test|spec|generated)\.[^.]+$|\.test\.tsx?$|\.spec\.tsx?$/;

function listNativeSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return listNativeSourceFiles(entryPath);
    }
    if (!/\.tsx?$/.test(entry.name) || NON_NATIVE_SUFFIX.test(entry.name)) {
      return [];
    }
    return [entryPath];
  });
}

function getPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function isBreakpointStyleObject(node: ts.ObjectLiteralExpression): boolean {
  if (node.properties.length === 0) return false;
  let hasKnownBreakpointKey = false;
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop)) return false;
    const key = getPropertyName(prop.name);
    if (!key || !BREAKPOINT_KEYS.has(key)) return false;
    hasKnownBreakpointKey = true;
  }
  return hasKnownBreakpointKey;
}

function findUnistylesBreakpointViolations(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  if (!source.includes("react-native-unistyles")) return [];

  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  // Track which local identifier imports StyleSheet from react-native-unistyles.
  const unistylesStyleSheetNames = new Set<string>();
  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === "react-native-unistyles" &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const spec of stmt.importClause.namedBindings.elements) {
        const imported = spec.propertyName ? spec.propertyName.text : spec.name.text;
        if (imported === "StyleSheet") {
          unistylesStyleSheetNames.add(spec.name.text);
        }
      }
    }
  }

  if (unistylesStyleSheetNames.size === 0) return [];

  const violations: string[] = [];
  const relPath = path.relative(SOURCE_ROOT, filePath);

  function lineOf(node: ts.Node): number {
    return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  }

  function inspectStyleSheetBody(node: ts.Node, runtimeParamName: string | null): void {
    // Check runtime parameter reads (`rt.breakpoint`, `rt.screen`, `rt.insets`)
    if (
      runtimeParamName &&
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === runtimeParamName &&
      (node.name.text === "breakpoint" ||
        node.name.text === "screen" ||
        node.name.text === "insets")
    ) {
      violations.push(`${relPath}:${lineOf(node)} reads ${runtimeParamName}.${node.name.text}`);
    }

    // Check inline breakpoint style objects `{ xs: ..., md: ... }` as values of style properties
    if (
      ts.isPropertyAssignment(node) &&
      ts.isObjectLiteralExpression(node.initializer) &&
      isBreakpointStyleObject(node.initializer)
    ) {
      const propName = getPropertyName(node.name) ?? "<computed>";
      if (propName !== "variants" && propName !== "size" && propName !== "breakpoints") {
        violations.push(`${relPath}:${lineOf(node)} has breakpoint style object on "${propName}"`);
      }
    }

    ts.forEachChild(node, (child) => inspectStyleSheetBody(child, runtimeParamName));
  }

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      unistylesStyleSheetNames.has(node.expression.expression.text) &&
      node.expression.name.text === "create" &&
      node.arguments.length >= 1
    ) {
      const arg = node.arguments[0];
      let runtimeParamName: string | null = null;
      if ((ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) && arg.parameters.length >= 2) {
        const param = arg.parameters[1].name;
        if (ts.isIdentifier(param)) {
          runtimeParamName = param.text;
        }
      }
      inspectStyleSheetBody(arg, runtimeParamName);
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

describe("Unistyles native theme-only invariant", () => {
  it("registers zero breakpoint or runtime-geometry dependencies in native StyleSheet.create calls", () => {
    const violations = listNativeSourceFiles(SOURCE_ROOT).flatMap(
      findUnistylesBreakpointViolations,
    );
    expect(violations).toEqual([]);
  });

  it("emits scalar numbers from bySizing and mapLayout on touch-primary devices without reading rt.breakpoint", () => {
    const scalar = bySizing({ touch: 44, pointer: 32 }, true);
    expect(typeof scalar).toBe("number");
    expect(scalar).toBe(44);

    const mapped = mapLayout(scalar, (value) => value + 8);
    expect(typeof mapped).toBe("number");
    expect(mapped).toBe(52);

    const guardedRuntime = {
      get breakpoint(): string {
        throw new Error("rt.breakpoint must not be read for scalar touch-primary sizing");
      },
    };
    expect(resolveDensity(guardedRuntime, scalar)).toBe(44);
  });
});
