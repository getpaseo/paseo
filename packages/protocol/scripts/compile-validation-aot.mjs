import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const zodAotEntry = require.resolve("zod-aot");
const zodAotRoot = resolve(dirname(zodAotEntry), "..");

export async function loadZodAotCompiler() {
  const [
    { loadSourceFile },
    { discoverSchemas },
    { compileSchemas },
    { generateCompiledFileContent },
  ] = await Promise.all([
    import(pathToFileURL(resolve(zodAotRoot, "dist/loader.js")).href),
    import(pathToFileURL(resolve(zodAotRoot, "dist/discovery.js")).href),
    import(pathToFileURL(resolve(zodAotRoot, "dist/core/pipeline.js")).href),
    import(pathToFileURL(resolve(zodAotRoot, "dist/cli/emitter.js")).href),
  ]);

  return { loadSourceFile, discoverSchemas, compileSchemas, generateCompiledFileContent };
}

// zod-aot is a devDependency, so published declarations must not import it. The emitter annotates
// every export with zod-aot's CompiledSchema type; this declares the same shape locally instead.
const ZOD_AOT_TYPE_IMPORT = 'import type { CompiledSchema as __CompiledSchema } from "zod-aot";';
const LOCAL_COMPILED_SCHEMA_TYPE = [
  "interface __ZodIssueLike { code: string; path: (string | number)[]; message: string; [key: string]: unknown }",
  "type __SafeParseResult<T> = { success: true; data: T } | { success: false; error: { issues: __ZodIssueLike[] } };",
  "interface __CompiledSchema<T> {",
  "  parse(input: unknown): T;",
  "  parseAsync(input: unknown): Promise<T>;",
  "  safeParse(input: unknown): __SafeParseResult<T>;",
  "  safeParseAsync(input: unknown): Promise<__SafeParseResult<T>>;",
  "}",
].join("\n");

function withoutZodAotTypeImport(content) {
  if (!content.includes(ZOD_AOT_TYPE_IMPORT)) {
    throw new Error(
      "zod-aot no longer emits its CompiledSchema type import; update compile-validation-aot.mjs so published declarations stay free of zod-aot",
    );
  }
  return content.replace(ZOD_AOT_TYPE_IMPORT, LOCAL_COMPILED_SCHEMA_TYPE);
}

export async function compileValidationAot(schemas, runtimeImportPath) {
  const { compileSchemas, generateCompiledFileContent } = await loadZodAotCompiler();
  // Temporary fork (getpaseo/zod-aot v0.21.9-paseo.1) enables dedupe + lazy codegen; switch back to npm
  // zod-aot once upstream PRs wakita181009/zod-aot#330, #331, and #332 are merged and released.
  const compiled = compileSchemas(schemas, { mode: "inline", dedupe: true });
  return withoutZodAotTypeImport(
    generateCompiledFileContent(compiled, runtimeImportPath, {
      zodCompat: false,
      lazy: true,
    }),
  );
}
