export {
  buildInternalWorkerCommand,
  resolveExternalJsRuntimeCommand,
  shouldAutoStartScriptEntry,
  spawnInternalIpcWorker,
} from "./internal/launch.js";
export type { InternalWorkerRole } from "./internal/roles.js";
export { tsLoaderExecArgv } from "./ts-loader.js";
