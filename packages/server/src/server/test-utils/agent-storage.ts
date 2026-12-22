import { mkdirSync } from "node:fs";
import path from "node:path";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentStorage, agentStorageSchema } from "../agent/agent-storage.js";
import { openDaemonDatabase } from "../database/index.js";

/** Reads or seeds the agents a daemon keeps in `paseoHome`, over a connection of its own. */
export async function withHomeAgentStorage<T>(
  paseoHome: string,
  run: (storage: AgentStorage) => Promise<T>,
): Promise<T> {
  mkdirSync(paseoHome, { recursive: true });
  const logger = createTestLogger();
  const database = openDaemonDatabase({
    path: path.join(paseoHome, "paseo.db"),
    modules: [agentStorageSchema],
    logger,
  });
  try {
    return await run(new AgentStorage(path.join(paseoHome, "agents"), logger, { database }));
  } finally {
    database.close();
  }
}
