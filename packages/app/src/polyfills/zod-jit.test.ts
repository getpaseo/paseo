import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { z } from "zod";
import { configureZodJit } from "./zod-jit.native";

it("turns off Zod's compiled parsers on native before the app entry loads schema modules", () => {
  const early = ts.createSourceFile(
    "install-early.ts",
    readFileSync(new URL("./install-early.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
  );
  expect(
    early.statements.some(
      (statement) =>
        ts.isExpressionStatement(statement) &&
        ts.isCallExpression(statement.expression) &&
        statement.expression.expression.getText(early) === "configureZodJit",
    ),
  ).toBe(true);

  configureZodJit();

  expect(z.config().jitless).toBe(true);
  expect(z.object({ id: z.string() }).parse({ id: "a", extra: 1 })).toEqual({ id: "a" });
});
