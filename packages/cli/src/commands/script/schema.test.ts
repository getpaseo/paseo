import { describe, expect, test } from "vitest";
import { workspaceScriptSchema, type WorkspaceScriptRow } from "./schema.js";

function renderRow(script: WorkspaceScriptRow): Record<string, string | number> {
  const result: Record<string, string | number> = {};
  for (const column of workspaceScriptSchema.columns) {
    result[column.header] =
      typeof column.field === "function"
        ? String(column.field(script))
        : String(script[column.field] ?? "-");
  }
  return result;
}

describe("workspaceScriptSchema", () => {
  test("reports local URL and active tunnel URL for running services without legacy proxy URLs", () => {
    const row = renderRow({
      scriptName: "web",
      type: "service",
      hostname: "web",
      port: 3000,
      localProxyUrl: null,
      publicProxyUrl: "https://demo.trycloudflare.com",
      proxyUrl: "https://demo.trycloudflare.com",
      tunnel: {
        exposureId: "service:wks_1:web",
        providerId: "cloudflared",
        state: "ready",
        url: "https://demo.trycloudflare.com",
        stability: "ephemeral",
        detail: null,
        error: null,
      },
      lifecycle: "running",
      health: "healthy",
      exitCode: null,
      terminalId: "term-1",
    });

    expect(row).toEqual({
      NAME: "web",
      TYPE: "service",
      LIFECYCLE: "running",
      HEALTH: "healthy",
      PORT: "3000",
      "LOCAL URL": "http://localhost:3000",
      TUNNEL: "https://demo.trycloudflare.com",
      TERMINAL: "term-1",
    });
  });

  test("shows tunnel state while connecting and dashes for stopped services", () => {
    const connecting = renderRow({
      scriptName: "api",
      type: "service",
      hostname: "api",
      port: 4000,
      localProxyUrl: null,
      publicProxyUrl: null,
      proxyUrl: null,
      tunnel: {
        exposureId: "service:wks_1:api",
        providerId: "cloudflared",
        state: "connecting",
        url: null,
        stability: null,
        detail: null,
        error: null,
      },
      lifecycle: "running",
      health: null,
      exitCode: null,
      terminalId: "term-2",
    });
    expect(connecting["LOCAL URL"]).toBe("http://localhost:4000");
    expect(connecting.TUNNEL).toBe("connecting");

    const stopped = renderRow({
      scriptName: "api",
      type: "service",
      hostname: "api",
      port: 4000,
      localProxyUrl: null,
      publicProxyUrl: null,
      proxyUrl: null,
      tunnel: null,
      lifecycle: "stopped",
      health: null,
      exitCode: 0,
      terminalId: null,
    });
    expect(stopped["LOCAL URL"]).toBe("-");
    expect(stopped.TUNNEL).toBe("-");
  });
});
