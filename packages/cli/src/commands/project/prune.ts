import type { Command } from "commander";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";
import { renderTable } from "../../output/table.js";
import { buildDaemonConnectionCommandError, connectToDaemon } from "../../utils/client.js";

interface PruneEntry {
  projectId: string;
  rootPath: string;
}

interface SkippedPruneEntry extends PruneEntry {
  reason: string;
}

/** `removed` is set after a real run, `wouldRemove` after a dry run. */
export interface ProjectPruneReport {
  removed?: PruneEntry[];
  wouldRemove?: PruneEntry[];
  skipped: SkippedPruneEntry[];
}

function prunedEntries(report: ProjectPruneReport): PruneEntry[] {
  return report.removed ?? report.wouldRemove ?? [];
}

interface PruneRow extends PruneEntry {
  action: "removed" | "would remove" | "skipped";
  reason: string;
}

const pruneRowSchema: OutputSchema<PruneRow> = {
  idField: "projectId",
  columns: [
    { header: "PROJECT ID", field: "projectId", width: 20 },
    { header: "ACTION", field: "action", width: 12 },
    { header: "REASON", field: "reason", width: 18 },
    { header: "PATH", field: "rootPath", width: 42 },
  ],
};

function toRow(entry: PruneEntry, action: PruneRow["action"], reason: string): PruneRow {
  return { projectId: entry.projectId, rootPath: entry.rootPath, action, reason };
}

function toRows(report: ProjectPruneReport): PruneRow[] {
  const action = report.removed ? "removed" : "would remove";
  return [
    ...prunedEntries(report).map((entry) => toRow(entry, action, "")),
    ...report.skipped.map((entry) => toRow(entry, "skipped", entry.reason)),
  ];
}

const projectPruneSchema: OutputSchema<ProjectPruneReport> = {
  // Quiet output names the projects that were, or would be, removed.
  idField: (report) =>
    prunedEntries(report)
      .map((entry) => entry.projectId)
      .join("\n"),
  columns: [],
  renderHuman: (result, options) => {
    const reports = result.type === "list" ? result.data : [result.data];
    const rows = reports.flatMap(toRows);
    if (rows.length === 0) return "No projects to prune.";
    return renderTable<PruneRow>({ type: "list", data: rows, schema: pruneRowSchema }, options);
  },
};

export async function runPruneCommand(
  options: CommandOptions & { dryRun?: boolean },
  _command: Command,
): Promise<SingleResult<ProjectPruneReport>> {
  const dryRun = options.dryRun === true;
  const client = await connectToDaemon({ target: options.daemonTarget }).catch((error: unknown) => {
    throw buildDaemonConnectionCommandError({ target: options.daemonTarget, error });
  });

  try {
    // COMPAT(projectPrune): added in v0.18.3, remove gate after 2027-06-01.
    if (!client.getLastServerInfoMessage()?.features?.projectPrune) {
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to prune projects.",
      } satisfies CommandError;
    }
    const { removed, wouldRemove, skipped } = await client.pruneProjects({ dryRun });
    return {
      type: "single",
      data: dryRun ? { wouldRemove, skipped } : { removed, skipped },
      schema: projectPruneSchema,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw { code: "PROJECT_PRUNE_FAILED", message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
