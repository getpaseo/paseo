import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);

export interface WindowsSlowStartGate {
  preloadPath: string;
  holdFile: string;
  heldFile: string;
  releaseFile: string;
  releasedFile: string;
  nativeKillFile: string;
}

/**
 * Writes a CommonJS preload script that explicitly gates node-pty's Windows ConPTY
 * output-worker readiness callback whenever `holdFile` exists. The preload fails loudly
 * if `ConoutConnection.prototype.onReady` cannot be patched, records `heldFile` as soon
 * as a spawn is held, waits until `releaseFile` appears, then records `releasedFile` and
 * invokes the readiness callback. It also logs each `WindowsPtyAgent.prototype.kill()`
 * invocation made while `holdFile` exists into `nativeKillFile`.
 */
export function writeWindowsSlowStartGate(options: {
  dir: string;
  onlyInWorker?: boolean;
}): WindowsSlowStartGate {
  const conoutPath = require.resolve("node-pty/lib/windowsConoutConnection");
  const agentPath = require.resolve("node-pty/lib/windowsPtyAgent");
  const preloadPath = join(options.dir, "windows-slow-start-preload.cjs");
  const holdFile = join(options.dir, "slow-start.hold");
  const heldFile = join(options.dir, "slow-start.held");
  const releaseFile = join(options.dir, "slow-start.release");
  const releasedFile = join(options.dir, "slow-start.released");
  const nativeKillFile = join(options.dir, "slow-start.native-kills");
  const guard = options.onlyInWorker
    ? `if (!process.argv.includes("--paseo-terminal-worker")) return;\n`
    : "";
  writeFileSync(
    preloadPath,
    `const fs = require("node:fs");
(function () {
  ${guard}const { ConoutConnection } = require(${JSON.stringify(conoutPath)});
  const { WindowsPtyAgent } = require(${JSON.stringify(agentPath)});
  const descriptor = Object.getOwnPropertyDescriptor(ConoutConnection.prototype, "onReady");
  if (!descriptor || !descriptor.get) {
    throw new Error("Expected ConoutConnection.prototype.onReady getter to exist");
  }
  const originalGet = descriptor.get;
  Object.defineProperty(ConoutConnection.prototype, "onReady", {
    configurable: true,
    get() {
      const register = originalGet.call(this);
      return (cb) =>
        register(() => {
          if (!fs.existsSync(${JSON.stringify(holdFile)})) {
            cb();
            return;
          }
          fs.writeFileSync(${JSON.stringify(heldFile)}, "1");
          const check = () => {
            if (fs.existsSync(${JSON.stringify(releaseFile)})) {
              fs.writeFileSync(${JSON.stringify(releasedFile)}, "1");
              cb();
              return;
            }
            setTimeout(check, 20);
          };
          check();
        });
    },
  });
  const originalKill = WindowsPtyAgent.prototype.kill;
  WindowsPtyAgent.prototype.kill = function () {
    if (fs.existsSync(${JSON.stringify(holdFile)})) {
      fs.appendFileSync(${JSON.stringify(nativeKillFile)}, "kill\\n");
    }
    return originalKill.call(this);
  };
})();
`,
  );
  return { preloadPath, holdFile, heldFile, releaseFile, releasedFile, nativeKillFile };
}
