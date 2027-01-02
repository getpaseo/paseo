export type {
  Pty,
  PtyBackend,
  PtyCloseBudget,
  PtyExit,
  PtySpawnRequest,
} from "./internal/lifecycle.js";
import type { PtyBackend } from "./internal/lifecycle.js";
import { createNodePtyBackend as createInternalNodePtyBackend } from "./internal/node-pty/index.js";

/** Creates a `PtyBackend` backed by `node-pty` for the current platform. */
export function createNodePtyBackend(): PtyBackend {
  return createInternalNodePtyBackend();
}
