// Preload with `--import`: records the URL of every module the process resolves from then on.
import { registerHooks } from "node:module";

const urls = new Set();
globalThis.resolvedModuleUrls = urls;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    urls.add(resolved.url);
    return resolved;
  },
});
