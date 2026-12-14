import type { Command } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import { resolveAgentEntry, type AgentLookupClient } from "../../utils/agent-directory.js";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";

interface AgentSetParentResult {
  agentId: string;
  parentAgentId: string;
  parentServerId: string | null;
  status: "attached";
}

const setParentSchema: OutputSchema<AgentSetParentResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId" },
    { header: "PARENT AGENT ID", field: "parentAgentId" },
    { header: "PARENT SERVER ID", field: "parentServerId" },
    { header: "STATUS", field: "status" },
  ],
};

export interface AgentSetParentOptions extends CommandOptions {
  parentServer?: string;
}

export interface AgentSetParentClient extends AgentLookupClient {
  setAgentParent(
    agentId: string,
    parentAgentId: string,
    options?: { parentServerId?: string },
  ): Promise<unknown>;
  close(): Promise<void>;
}

export async function runSetParentCommand(
  agentIdArg: string,
  parentIdArg: string,
  options: AgentSetParentOptions,
  _command: Command,
): Promise<SingleResult<AgentSetParentResult>> {
  return setAgentParent(agentIdArg, parentIdArg, options);
}

export async function setAgentParent(
  agentIdArg: string,
  parentIdArg: string,
  options: AgentSetParentOptions,
  connect: (
    options: Parameters<typeof connectToDaemon>[0],
  ) => Promise<AgentSetParentClient> = connectToDaemon,
): Promise<SingleResult<AgentSetParentResult>> {
  const client = await connect({ target: options.daemonTarget });

  try {
    const agent = await resolveAgentEntry(client, agentIdArg);
    if (!agent) {
      throw {
        code: "AGENT_NOT_FOUND",
        message: `Agent not found: ${agentIdArg}`,
      } satisfies CommandError;
    }

    const parentServerId = options.parentServer?.trim() || undefined;
    let resolvedParentAgentId: string;
    if (parentServerId) {
      resolvedParentAgentId = parentIdArg.trim();
      if (!resolvedParentAgentId) {
        throw {
          code: "INVALID_PARENT",
          message: "Parent agent ID is required",
        } satisfies CommandError;
      }
    } else {
      const parent = await resolveAgentEntry(client, parentIdArg);
      if (!parent) {
        throw {
          code: "PARENT_AGENT_NOT_FOUND",
          message: `Parent agent not found: ${parentIdArg}`,
        } satisfies CommandError;
      }
      resolvedParentAgentId = parent.id;
    }

    await client.setAgentParent(
      agent.id,
      resolvedParentAgentId,
      parentServerId ? { parentServerId } : undefined,
    );

    return {
      type: "single",
      data: {
        agentId: agent.id,
        parentAgentId: resolvedParentAgentId,
        parentServerId: parentServerId ?? null,
        status: "attached",
      },
      schema: setParentSchema,
    };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw {
      code: "SET_PARENT_FAILED",
      message: `Failed to set agent parent: ${message}`,
    } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
