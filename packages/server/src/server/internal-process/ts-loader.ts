import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export type TypeScriptLoaderMode = "none" | "tsx" | "strip-types";

let cachedTsxImportUrl: string | null = null;

function resolveTsxImportUrl(): string {
  if (cachedTsxImportUrl === null) {
    const require = createRequire(import.meta.url);
    cachedTsxImportUrl = pathToFileURL(require.resolve("tsx")).href;
  }
  return cachedTsxImportUrl;
}

function buildStripTypesExecArgv(): string[] {
  const loaderUrl = new URL("./internal/ts-extension-loader.mjs", import.meta.url).href;
  const importSource = [
    'import { register } from "node:module";',
    'import { pathToFileURL } from "node:url";',
    `register(${JSON.stringify(loaderUrl)}, pathToFileURL("./"));`,
  ].join(" ");
  return [
    "--experimental-strip-types",
    "--import",
    `data:text/javascript,${encodeURIComponent(importSource)}`,
  ];
}

export function tsLoaderExecArgv(
  entryPath: string,
  mode: Exclude<TypeScriptLoaderMode, "none">,
): string[] {
  if (!entryPath.endsWith(".ts")) {
    return [];
  }
  if (mode === "tsx") {
    return ["--import", resolveTsxImportUrl()];
  }
  return buildStripTypesExecArgv();
}
