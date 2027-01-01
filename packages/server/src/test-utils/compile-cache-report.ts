// What Node prints under NODE_DEBUG_NATIVE=COMPILE_CACHE is its only account of what it cached and
// reused. The wording differs between Node releases, so tests match it through here.

/** Captures the final cache path Node checks before compiling an ES module. */
export function compileCachePathOf(sourceFile: string): RegExp {
  return new RegExp(String.raw`reading cache from (.+) for ESM .*${pathPattern(sourceFile)}\.\.\.`);
}

/** Matches Node saving `sourceFile`, a `/`-separated path suffix, to the cache. */
export function compileCacheWriteOf(sourceFile: string): RegExp {
  return new RegExp(String.raw`writing cache for .*${pathPattern(sourceFile)} .*success`);
}

/** Matches Node running `sourceFile` from the cache instead of compiling it. */
export function compileCacheReadOf(sourceFile: string): RegExp {
  return new RegExp(String.raw`cache for .*${pathPattern(sourceFile)} was accepted`);
}

function pathPattern(sourceFile: string): string {
  const separator = String.raw`[\\/]`;
  return separator + sourceFile.replaceAll(".", String.raw`\.`).replaceAll("/", separator);
}
