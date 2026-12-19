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

export async function compileValidationAot(schemas, runtimeImportPath) {
  const { compileSchemas, generateCompiledFileContent } = await loadZodAotCompiler();
  // Temporary fork (getpaseo/zod-aot v0.21.9-paseo.1) enables dedupe + lazy codegen; switch back to npm
  // zod-aot once upstream PRs wakita181009/zod-aot#330, #331, and #332 are merged and released.
  const compiled = compileSchemas(schemas, { mode: "inline", dedupe: true });
  return generateCompiledFileContent(compiled, runtimeImportPath, {
    zodCompat: false,
    lazy: true,
  });
}
