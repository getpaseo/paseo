export type {
  Pty,
  PtyBackend,
  PtyCloseBudget,
  PtyExit,
  PtySpawnRequest,
} from "./internal/lifecycle.js";
export {
  createNodePtyBackend,
  type CreateNodePtyBackendOptions,
} from "./internal/node-pty/index.js";
