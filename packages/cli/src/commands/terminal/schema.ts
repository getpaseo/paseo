import type { PaseoTerminal } from "@getpaseo/client";
import { formatShortTerminalId } from "@getpaseo/protocol/terminal-id";
import type { OutputSchema } from "../../output/index.js";

export type TerminalRow = PaseoTerminal;

export interface TerminalKillRow {
  terminalId: string;
  success: boolean;
}

export const terminalSchema: OutputSchema<TerminalRow> = {
  idField: "id",
  columns: [
    { header: "ID", field: (row) => formatShortTerminalId(row.id), width: 12 },
    { header: "NAME", field: "name", width: 24 },
    { header: "CWD", field: "cwd", width: 48 },
    { header: "WORKSPACE", field: "workspaceId", width: 24 },
  ],
};

export const terminalKillSchema: OutputSchema<TerminalKillRow> = {
  idField: "terminalId",
  columns: [
    { header: "ID", field: (row) => formatShortTerminalId(row.terminalId), width: 12 },
    { header: "SUCCESS", field: "success", width: 8 },
  ],
};
