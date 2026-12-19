import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const protocolRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = require.resolve("typescript/bin/tsc");

// A consumer installs only `dependencies`. Any declaration that imports a devDependency fails
// their `tsc` with TS2307 whenever skipLibCheck is off (issue #14003: `zod-aot` in ws-outbound.aot.d.ts).
let scratch: string;
let publishedDist: string;
let installedPackage: string;

async function listDeclarationFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        return listDeclarationFiles(path);
      }
      return entry.name.endsWith(".d.ts") ? [path] : [];
    }),
  );
  return nested.flat();
}

function packageNameOf(specifier: string): string {
  const [scope, name] = specifier.split("/");
  return specifier.startsWith("@") ? `${scope}/${name}` : scope;
}

function bareImportSpecifiers(declaration: string): string[] {
  return ts
    .preProcessFile(declaration, true, true)
    .importedFiles.map((imported) => imported.fileName)
    .filter((specifier) => !specifier.startsWith(".") && !specifier.startsWith("node:"));
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "paseo-protocol-dts-"));
  // Mirrors `npm install @getpaseo/protocol` into a project that has zod but not zod-aot.
  installedPackage = join(scratch, "consumer/node_modules/@getpaseo/protocol");
  publishedDist = join(installedPackage, "dist");
  await mkdir(installedPackage, { recursive: true });
  await run(
    process.execPath,
    [
      tscBin,
      "-p",
      join(protocolRoot, "tsconfig.json"),
      "--incremental",
      "false",
      "--emitDeclarationOnly",
      "--declarationMap",
      "false",
      "--outDir",
      publishedDist,
    ],
    { cwd: protocolRoot },
  );

  await copyFile(join(protocolRoot, "package.json"), join(installedPackage, "package.json"));
  const nodeModules = join(scratch, "consumer/node_modules");
  await symlink(dirname(require.resolve("zod/package.json")), join(nodeModules, "zod"), "junction");
  await mkdir(join(nodeModules, "@types"), { recursive: true });
  await symlink(
    dirname(require.resolve("@types/node/package.json")),
    join(nodeModules, "@types/node"),
    "junction",
  );
}, 180_000);

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("published @getpaseo/protocol declarations", () => {
  it("import only runtime dependencies", async () => {
    const manifest = JSON.parse(await readFile(join(protocolRoot, "package.json"), "utf8"));
    const runtimeDependencies = new Set(Object.keys(manifest.dependencies));

    const offenders: string[] = [];
    for (const file of await listDeclarationFiles(publishedDist)) {
      const declaration = await readFile(file, "utf8");
      for (const specifier of bareImportSpecifiers(declaration)) {
        if (!runtimeDependencies.has(packageNameOf(specifier))) {
          offenders.push(`${file.slice(publishedDist.length + 1)} imports "${specifier}"`);
        }
      }
    }

    expect([...new Set(offenders)]).toEqual([]);
  });

  it("type-check in a consumer that has not installed devDependencies", async () => {
    const consumer = join(scratch, "consumer");
    await writeFile(
      join(consumer, "index.ts"),
      [
        'import { validateWSOutboundMessage } from "@getpaseo/protocol/validation/ws-outbound";',
        'import type { WSOutboundMessage } from "@getpaseo/protocol/messages";',
        // The generated validators are exported (`./*`), so a consumer's compiler can reach them.
        'import type * as GeneratedValidators from "@getpaseo/protocol/generated/validation/ws-outbound.aot";',
        "export type Validated = ReturnType<typeof validateWSOutboundMessage>;",
        "export type Generated = typeof GeneratedValidators;",
        "export type Outbound = WSOutboundMessage;",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          types: ["node"],
        },
        include: ["index.ts"],
      }),
    );

    const result = await run(process.execPath, [tscBin, "-p", "tsconfig.json"], {
      cwd: consumer,
    }).then(
      () => ({ exitCode: 0, output: "" }),
      (error: { code: number; stdout: string }) => ({ exitCode: error.code, output: error.stdout }),
    );

    expect(result).toEqual({ exitCode: 0, output: "" });
  });

  it("declare the same validator contract as zod-aot's CompiledSchema", async () => {
    // The generator swaps zod-aot's type for a local copy; a compiler upgrade that changes the
    // contract must fail here instead of leaving two definitions to compare by hand.
    const scratchRoot = join(protocolRoot, "codegen/generated");
    await mkdir(scratchRoot, { recursive: true });
    const checkDir = await mkdtemp(join(scratchRoot, "paseo-compiled-schema-"));
    try {
      await writeFile(
        join(checkDir, "contract.ts"),
        [
          'import type { CompiledSchema } from "zod-aot";',
          'import { WSOutboundEnvelope } from "../../../src/generated/validation/ws-outbound.aot.js";',
          "type Local = typeof WSOutboundEnvelope;",
          "export const toCompiler: CompiledSchema<unknown> = {} as Local;",
          "export const toLocal: Local = {} as CompiledSchema<unknown>;",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(checkDir, "tsconfig.json"),
        JSON.stringify({
          extends: join(protocolRoot, "tsconfig.json"),
          compilerOptions: {
            noEmit: true,
            rootDir: protocolRoot,
            declaration: false,
            declarationMap: false,
          },
          include: ["contract.ts"],
        }),
      );

      const result = await run(process.execPath, [tscBin, "-p", join(checkDir, "tsconfig.json")], {
        cwd: protocolRoot,
      }).then(
        () => ({ exitCode: 0, output: "" }),
        (error: { code: number; stdout: string }) => ({
          exitCode: error.code,
          output: error.stdout,
        }),
      );

      expect(result).toEqual({ exitCode: 0, output: "" });
    } finally {
      await rm(checkDir, { recursive: true, force: true });
    }
  });
}, 180_000);
