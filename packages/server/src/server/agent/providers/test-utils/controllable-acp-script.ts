import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface ControllableAcpScriptConfig {
  pidLog?: string;
  methodLog: string;
  cancelMode?: "responsive" | "ignore";
  ignoreSigterm?: boolean;
  resumeMode: "load" | "resume" | "none";
  responsiveDelayMs?: number;
  loadResult?: Record<string, unknown>;
}

export interface ControllableAcpLogEntry {
  pid: number;
  method: string;
  params?: unknown;
}

export async function readControllableAcpLog(logPath: string): Promise<ControllableAcpLogEntry[]> {
  const raw = await readFile(logPath, "utf8");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ControllableAcpLogEntry);
}

/**
 * Writes a controllable stdio ACP subprocess script that records received JSON-RPC methods
 * and handles initialize, session/new, session/load, session/resume, session/prompt, and cancel.
 */
export async function writeControllableAcpScript(
  dir: string,
  config: ControllableAcpScriptConfig,
): Promise<string> {
  const scriptPath = path.join(dir, "controllable-acp.mjs");
  const normalized = {
    cancelMode: config.cancelMode ?? "responsive",
    loadResult: config.loadResult ?? {},
    ...config,
  };
  await writeFile(
    scriptPath,
    [
      `import { appendFileSync } from "node:fs";`,
      `import { createInterface } from "node:readline";`,
      `const cfg = ${JSON.stringify(normalized)};`,
      `if (cfg.pidLog) { appendFileSync(cfg.pidLog, String(process.pid) + "\\n"); }`,
      `if (cfg.ignoreSigterm) { process.on("SIGTERM", () => {}); }`,
      `const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");`,
      `let pendingPromptId = null;`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  if (!line.trim()) return;`,
      `  const msg = JSON.parse(line);`,
      `  appendFileSync(cfg.methodLog, JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + "\\n");`,
      `  if (msg.method === "initialize") {`,
      `    const agentCapabilities =`,
      `      cfg.resumeMode === "load"`,
      `        ? { loadSession: true }`,
      `        : cfg.resumeMode === "resume"`,
      `          ? { sessionCapabilities: { resume: {} } }`,
      `          : {};`,
      `    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities } });`,
      `    return;`,
      `  }`,
      `  if (msg.method === "session/new") {`,
      `    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-session-1" } });`,
      `    return;`,
      `  }`,
      `  if (msg.method === "session/load" || msg.method === "session/resume") {`,
      `    write({ jsonrpc: "2.0", id: msg.id, result: cfg.loadResult });`,
      `    return;`,
      `  }`,
      `  if (msg.method === "session/prompt") {`,
      `    const text = msg.params?.prompt?.[0]?.text ?? "";`,
      `    if (text.startsWith("hang")) {`,
      `      pendingPromptId = msg.id;`,
      `      write({`,
      `        jsonrpc: "2.0",`,
      `        method: "session/update",`,
      `        params: {`,
      `          sessionId: msg.params.sessionId,`,
      `          update: { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Long op", status: "in_progress" },`,
      `        },`,
      `      });`,
      `      return;`,
      `    }`,
      `    write({`,
      `      jsonrpc: "2.0",`,
      `      method: "session/update",`,
      `      params: {`,
      `        sessionId: msg.params.sessionId,`,
      `        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } },`,
      `      },`,
      `    });`,
      `    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });`,
      `    return;`,
      `  }`,
      `  if (msg.method === "session/cancel") {`,
      `    if (cfg.cancelMode === "responsive" && pendingPromptId !== null) {`,
      `      const id = pendingPromptId;`,
      `      pendingPromptId = null;`,
      `      setTimeout(() => write({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }), cfg.responsiveDelayMs ?? 30);`,
      `    }`,
      `    return;`,
      `  }`,
      `  if (msg.id !== undefined) {`,
      `    write({ jsonrpc: "2.0", id: msg.id, result: {} });`,
      `  }`,
      `});`,
    ].join("\n"),
    "utf8",
  );
  return scriptPath;
}
