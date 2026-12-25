import path from "node:path";
import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import { onTestFinished } from "vitest";

import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  createInProcessInstancePort,
  createProviderInstanceStorage,
  providerInstancesSchema,
  type ProviderInstanceOverride,
  type ProviderInstancePort,
} from "../agent/provider-instances/index.js";
import { createTempDir } from "../../test-utils/temp-dir.js";

/** The environment an isolated Claude launch must not inherit. */
export const CLAUDE_AMBIENT_AUTH = [
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

/** The environment an isolated Codex launch must not inherit. */
export const CODEX_AMBIENT_AUTH = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
];

/** Open a provider-instance database for the current test and close it when the test finishes. */
export function openProviderInstanceTestDatabase(dbPath = ":memory:"): DaemonDatabase {
  const database = openDaemonDatabase({
    path: dbPath,
    modules: [providerInstancesSchema],
    logger: createTestLogger(),
  });
  onTestFinished(() => database.close());
  return database;
}

/** One configured instance of `baseProvider`, saved under a temporary Paseo home. */
export async function createInstanceFixture(baseProvider: string) {
  const id = `${baseProvider}-work`;
  const home = await createTempDir(`${baseProvider}-instance-`);
  const database = openProviderInstanceTestDatabase();
  const storage = createProviderInstanceStorage({ paseoHome: home, database });
  return {
    id,
    home,
    /** Stands for the user's own CLI home. */
    userHome: path.join(home, "user-home"),
    managedPath: storage.directoryPath(id),
    prepareHome: () => storage.forInstance(id, baseProvider).ensureDirectory(),
    port(override: ProviderInstanceOverride, hooks: ProviderInstanceHooks) {
      const label = () => id;
      return createInProcessInstancePort({ id, baseProvider, label, override, storage, hooks });
    },
  };
}

/** What a launch gets. The order of the removed names means nothing. */
export async function launch(port: ProviderInstancePort) {
  const runtime = await port.resolveRuntime();
  return { ...runtime, unsetEnv: new Set(runtime.unsetEnv) };
}
