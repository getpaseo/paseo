import type { PaseoTerminal } from "@getpaseo/client";
import type { OutputSchema } from "../../output/index.js";

export type TerminalRow = PaseoTerminal;

export interface TerminalKillRow {
  terminalId: string;
  success: boolean;
}

// A `trm_` id keeps its prefix and the same eight random characters a UUID shows.
function shortTerminalId(id: string): string {
  return id.slice(0, id.startsWith("trm_") ? 12 : 8);
}

export const terminalSchema: OutputSchema<TerminalRow> = {
  idField: "id",
  columns: [
    { header: "ID", field: (row) => shortTerminalId(row.id), width: 12 },
    { header: "NAME", field: "name", width: 24 },
    { header: "CWD", field: "cwd", width: 48 },
    { header: "WORKSPACE", field: "workspaceId", width: 24 },
  ],
};

export const terminalKillSchema: OutputSchema<TerminalKillRow> = {
  idField: "terminalId",
  columns: [
    { header: "ID", field: (row) => shortTerminalId(row.terminalId), width: 12 },
    { header: "SUCCESS", field: "success", width: 8 },
  ],
};
