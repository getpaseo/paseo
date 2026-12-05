import type { Command } from "commander";
import { buildDaemonConnectionCommandError, connectToDaemon } from "../../utils/client.js";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";

interface WorkspacePinResult {
  workspaceId: string;
  pinned: boolean;
  pinnedAt: string | null;
}

const workspacePinSchema: OutputSchema<WorkspacePinResult> = {
  idField: "workspaceId",
  columns: [
    { header: "WORKSPACE ID", field: "workspaceId", width: 20 },
    { header: "PINNED", field: (result) => (result.pinned ? "yes" : "no"), width: 8 },
    { header: "PINNED AT", field: (result) => result.pinnedAt ?? "", width: 26 },
  ],
};

export async function runPinCommand(
  workspaceId: string,
  options: CommandOptions & { unpin?: boolean },
  _command: Command,
): Promise<SingleResult<WorkspacePinResult>> {
  const pinned = !options.unpin;
  const client = await connectToDaemon({ target: options.daemonTarget }).catch((error: unknown) => {
    throw buildDaemonConnectionCommandError({ target: options.daemonTarget, error });
  });
  try {
    // COMPAT(workspacePinning): added in v0.1.107, remove gate after 2027-01-12.
    if (!client.getLastServerInfoMessage()?.features?.workspacePinning) {
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to pin workspaces.",
      } satisfies CommandError;
    }
    const applied = await client.setWorkspacePinned(workspaceId, pinned);
    return {
      type: "single",
      data: { workspaceId, pinned: applied.pinnedAt !== null, pinnedAt: applied.pinnedAt },
      schema: workspacePinSchema,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw { code: "WORKSPACE_PIN_FAILED", message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
