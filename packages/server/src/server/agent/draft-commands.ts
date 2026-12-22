import type { Logger } from "pino";
import type { AgentClient, AgentSessionConfig, AgentSlashCommand } from "./agent-sdk-types.js";

export async function listCommandsInTemporarySession(
  client: AgentClient,
  config: AgentSessionConfig,
  logger: Logger,
): Promise<AgentSlashCommand[]> {
  const session = await client.createSession(config);
  try {
    if (!session.listCommands) {
      throw new Error(`Provider '${config.provider}' does not support listing commands`);
    }
    return await session.listCommands();
  } finally {
    try {
      await session.close();
    } catch (error) {
      logger.warn(
        { err: error, provider: config.provider },
        "Failed to close draft command listing session",
      );
    }
  }
}
