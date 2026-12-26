import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { createPluginImportReader } from "./compiler-imports.js";

async function readImports(filename: string, text: string) {
  const directory = await createTempDir("paseo-plugin-imports-");
  const file = path.join(directory, filename);
  await writeFile(file, text);
  return { directory, imports: createPluginImportReader(directory).read(file) };
}

describe("plugin import reader", () => {
  it("reports every import form with its kind and whether it is erased", async () => {
    const { imports } = await readImports(
      "module.ts",
      `/// <reference types="lantern-types" />
import def from "pkg-default";
import * as all from "pkg-namespace";
import { value } from "pkg-value";
import { type OnlyType } from "pkg-inline-type";
import { type MixedType, mixedValue } from "pkg-mixed";
import type { Erased } from "pkg-import-type";
import typeDefault, { type Other } from "pkg-default-with-type";
import {} from "pkg-empty-bindings";
import "pkg-side-effect";
export { reexported } from "pkg-reexport";
export type { ReexportedType } from "pkg-export-type";
export { type InlineReexport } from "pkg-inline-reexport";
export * from "pkg-star";
import legacy = require("pkg-import-equals");
import type legacyType = require("pkg-import-equals-type");
type Imported = import("pkg-type-query").Shape;
/** @type {import("pkg-jsdoc-in-ts").Ignored} */
const lazy = () => import("pkg-dynamic");
const loaded = require("pkg-require");
const notAnImport = load("pkg-not-require");
export const unused = [def, all, value, mixedValue, typeDefault, legacy, lazy, loaded, notAnImport];
`,
    );
    expect(imports).toEqual([
      { specifier: "pkg-default", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-namespace", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-value", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-inline-type", kind: "import-statement", typeOnly: true },
      { specifier: "pkg-mixed", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-import-type", kind: "import-statement", typeOnly: true },
      { specifier: "pkg-default-with-type", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-empty-bindings", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-side-effect", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-reexport", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-export-type", kind: "import-statement", typeOnly: true },
      { specifier: "pkg-inline-reexport", kind: "import-statement", typeOnly: true },
      { specifier: "pkg-star", kind: "import-statement", typeOnly: false },
      { specifier: "pkg-import-equals", kind: "require-call", typeOnly: false },
      { specifier: "pkg-import-equals-type", kind: "require-call", typeOnly: true },
      { specifier: "pkg-type-query", kind: "import-statement", typeOnly: true },
      { specifier: "pkg-dynamic", kind: "dynamic-import", typeOnly: false },
      { specifier: "pkg-require", kind: "require-call", typeOnly: false },
      { specifier: "lantern-types", kind: "type-reference", typeOnly: true },
    ]);
  });

  it("ignores imports written only in JSDoc comments", async () => {
    const { imports } = await readImports(
      "module.js",
      `/** @import { Shape } from "pkg-jsdoc-import" */
/** @typedef {import("pkg-jsdoc-typedef").Shape} Shape */
/** @param {import("pkg-jsdoc-param").Shape} shape */
export function measure(shape) { return import("pkg-dynamic"); }
`,
    );
    expect(imports).toEqual([
      { specifier: "pkg-dynamic", kind: "dynamic-import", typeOnly: false },
    ]);
  });

  it("treats every import of a declaration file as erased", async () => {
    const { directory, imports } = await readImports(
      "module.d.ts",
      `/// <reference path="./globals.d.ts" />
import { Shape } from "pkg-declared";
export { Other } from "pkg-declared-reexport";
/** Members carry long docs in published declarations. @see {@link Shape} */
export declare function measure(shape: Shape): import("pkg-declared-query").Size;
`,
    );
    expect(imports).toEqual([
      { specifier: "pkg-declared", kind: "import-statement", typeOnly: true },
      { specifier: "pkg-declared-reexport", kind: "import-statement", typeOnly: true },
      { specifier: "pkg-declared-query", kind: "import-statement", typeOnly: true },
      {
        specifier: path.join(directory, "globals.d.ts"),
        kind: "import-statement",
        typeOnly: true,
      },
    ]);
  });
});
