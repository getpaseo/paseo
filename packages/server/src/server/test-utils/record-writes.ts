import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";

/** Returns a function that counts the stored agent record writes a change causes. */
export function countRecordWrites(manager: AgentManager, storage: AgentStorage) {
  let writes = 0;
  storage.onRecordChange(() => {
    writes += 1;
  });
  return async function writesDuring(change: () => Promise<unknown>): Promise<number> {
    writes = 0;
    await change();
    await manager.flush();
    await storage.flush();
    return writes;
  };
}
