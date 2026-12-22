import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import type { OutputSchema } from "../../output/index.js";

export type WorkspaceScriptRow = WorkspaceScriptPayload;

function formatLocalUrl(script: WorkspaceScriptRow): string {
  if (script.type !== "service" || script.lifecycle !== "running" || script.port === null) {
    return "-";
  }
  return `http://localhost:${script.port}`;
}

function formatTunnel(script: WorkspaceScriptRow): string {
  if (script.tunnel) {
    return script.tunnel.url ?? script.tunnel.state;
  }
  if (script.publicProxyUrl) {
    return script.publicProxyUrl;
  }
  return "-";
}

export const workspaceScriptSchema: OutputSchema<WorkspaceScriptRow> = {
  idField: "scriptName",
  columns: [
    { header: "NAME", field: "scriptName", width: 20 },
    { header: "TYPE", field: "type", width: 9 },
    { header: "LIFECYCLE", field: "lifecycle", width: 10 },
    { header: "HEALTH", field: (script) => script.health ?? "-", width: 10 },
    { header: "PORT", field: (script) => script.port ?? "-", width: 7 },
    { header: "LOCAL URL", field: formatLocalUrl, width: 24 },
    { header: "TUNNEL", field: formatTunnel, width: 42 },
    { header: "TERMINAL", field: (script) => script.terminalId ?? "-", width: 12 },
  ],
};
