import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import { afterAll, afterEach } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  AgentStorage,
  agentStorageSchema,
  type AgentStorageOptions,
} from "../agent/agent-storage.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";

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

// Instances made for one directory share a database, like a daemon before and after a restart.
const databases = new Map<string, DaemonDatabase>();
const opened: DaemonDatabase[] = [];

afterEach(() => databases.clear());

// Not afterEach: a test's `onTestFinished` cleanup runs after it and still writes agents.
afterAll(() => {
  for (const database of opened.splice(0)) database.close();
});

function testDatabaseFor(baseDir: string): DaemonDatabase {
  const key = path.resolve(baseDir);
  const shared = databases.get(key);
  if (shared) return shared;
  const database = openDaemonDatabase({
    path: ":memory:",
    modules: [agentStorageSchema],
    logger: createTestLogger(),
  });
  databases.set(key, database);
  opened.push(database);
  return database;
}

/** `AgentStorage` for one test, over an in-memory database that is closed with the test file. */
export class TestAgentStorage extends AgentStorage {
  constructor(baseDir: string, logger: Logger, options?: AgentStorageOptions) {
    super(baseDir, logger, options ?? { database: testDatabaseFor(baseDir) });
  }
}
