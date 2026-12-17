import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Workflow 编辑器的真实地址 —— 桌面端这一侧的唯一来源。
 *
 * 为什么不让渲染进程自己拼一个常量：端口是可配置的（WORKFLOW_PORT），
 * 而且实际端口可能因为占用而漂移。写死一个 18789，
 * 用户一旦改过端口，点「Workflow」就是打开一个空页面 —— 这种失败还特别难看出来。
 *
 * 权威来源是扩展自己落盘的指针文件（0600，只有本机可读），渲染进程读不到文件系统，
 * 所以由主进程读、再经命令表送过去。
 */

/** 与 packages/extensions/workflow/src/index.ts 的 DEFAULT_PORT 一致。 */
const DEFAULT_WORKFLOW_EDITOR_PORT = 18789;

interface WorkflowPortFile {
  port?: unknown;
  url?: unknown;
}

function readPortFile(): { url: string; port: number } | null {
  // 本机可能装着不止一个引擎（各自的 agent 目录不同），谁的指针新用谁。
  for (const agentDir of [join(homedir(), ".lyu", "agent"), join(homedir(), ".pi", "agent")]) {
    let parsed: WorkflowPortFile;
    try {
      parsed = JSON.parse(
        readFileSync(join(agentDir, "workflow-server.json"), "utf8"),
      ) as WorkflowPortFile;
    } catch {
      continue;
    }
    const port = typeof parsed.port === "number" ? parsed.port : Number.NaN;
    if (!Number.isInteger(port) || port <= 0) continue;
    const url =
      typeof parsed.url === "string" && parsed.url.length > 0
        ? parsed.url
        : `http://127.0.0.1:${port}`;
    return { url, port };
  }
  return null;
}

function envPort(): number | null {
  const raw = process.env.WORKFLOW_PORT;
  if (!raw) return null;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 ? port : null;
}

export function resolveWorkflowEditorUrl(): string {
  // 显式环境变量优先：它代表用户此刻的意图，比上次落盘的指针更可信。
  const fromEnv = envPort();
  if (fromEnv !== null) return `http://127.0.0.1:${fromEnv}`;

  const fromFile = readPortFile();
  if (fromFile) return fromFile.url;

  return `http://127.0.0.1:${DEFAULT_WORKFLOW_EDITOR_PORT}`;
}
