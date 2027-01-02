import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);

/**
 * Writes a CommonJS preload script that delays node-pty's Windows ConPTY output-worker
 * readiness callback whenever `flagFile` exists. Used to exercise real slow-start (>5s)
 * Windows terminal creation and close paths without mutating the test runner's own module cache.
 */
export function writeWindowsSlowStartPreload(options: {
  dir: string;
  flagFile: string;
  delayMs: number;
  onlyInWorker?: boolean;
}): string {
  const conoutPath = require.resolve("node-pty/lib/windowsConoutConnection");
  const preloadPath = join(options.dir, "windows-slow-start-preload.cjs");
  const guard = options.onlyInWorker
    ? `if (!process.argv.includes("--paseo-terminal-worker")) return;\n`
    : "";
  writeFileSync(
    preloadPath,
    `const fs = require("node:fs");
(function () {
  ${guard}const { ConoutConnection } = require(${JSON.stringify(conoutPath)});
  const descriptor = Object.getOwnPropertyDescriptor(ConoutConnection.prototype, "onReady");
  if (!descriptor || !descriptor.get) return;
  const originalGet = descriptor.get;
  Object.defineProperty(ConoutConnection.prototype, "onReady", {
    configurable: true,
    get() {
      const register = originalGet.call(this);
      return (cb) =>
        register(() => {
          if (fs.existsSync(${JSON.stringify(options.flagFile)})) {
            setTimeout(cb, ${options.delayMs});
            return;
          }
          cb();
        });
    },
  });
})();
`,
  );
  return preloadPath;
}
