import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Workflow 编辑器的真实地址 —— 桌面端这一侧的唯一来源。
 *
 * 为什么不让渲染进程自己拼一个常量：端口是可配置的（扩展侧认 WORKFLOW_PORT），
 * 而且实际端口可能因为占用而漂移。写死一个 18789，
 * 用户一旦改过端口，点「Workflow」就是打开一个空页面 —— 这种失败还特别难看出来。
 *
 * 权威来源是扩展自己落盘的指针文件（0600，只有本机可读），渲染进程读不到文件系统，
 * 所以由主进程读、再经命令表送过去。
 */

/** 与 packages/extensions/workflow/src/index.ts 的 DEFAULT_PORT 一致。 */
const DEFAULT_WORKFLOW_EDITOR_PORT = 18789;

/**
 * 指针文件可能落在几个 agentDir 里的任意一个 —— 取决于用户此刻用哪个 pi 系引擎跑会话
 * （不同引擎各用各的目录，比如 ~/.pi/agent 与 ~/.lux/agent）。
 * 谁最新、谁的服务还活着，就用谁。
 */
const AGENT_DIRS = [".lux", ".pi"].map((name) => join(homedir(), name, "agent"));

interface WorkflowPortFile {
  port?: unknown;
  url?: unknown;
  pid?: unknown;
  updatedAt?: unknown;
}

interface Pointer {
  url: string;
  port: number;
  /** 指针里写的 pid 是否还活着；没写 pid 当作未知（保留）。 */
  live: boolean;
  updatedAt: number;
}

/** 指针里那个 pid 还在不在。EPERM 表示进程存在但没权限发信号，也算活着。 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function toPointer(parsed: WorkflowPortFile): Pointer | null {
  const port = typeof parsed.port === "number" ? parsed.port : Number.NaN;
  if (!Number.isInteger(port) || port <= 0) return null;
  const url =
    typeof parsed.url === "string" && parsed.url.length > 0
      ? parsed.url
      : `http://127.0.0.1:${port}`;
  const pid = typeof parsed.pid === "number" ? parsed.pid : null;
  return {
    url,
    port,
    live: pid === null || isPidAlive(pid),
    updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
  };
}

function readPointer(agentDir: string): Pointer | null {
  let parsed: WorkflowPortFile;
  try {
    parsed = JSON.parse(
      readFileSync(join(agentDir, "workflow-server.json"), "utf8"),
    ) as WorkflowPortFile;
  } catch {
    return null;
  }
  return toPointer(parsed);
}

/**
 * 从所有 agentDir 的指针里挑一个能用的。
 *
 * 必须挑活的：留下的陈旧指针（服务早就退了、端口被别的进程或啥也没占）会让我们
 * 去探测一个没人听的端口，界面报「本地服务没有响应」—— 而真正的服务在另一个
 * agentDir 的指针里好好跑着。活的里面再取 updatedAt 最新的。
 * 全都死了就别猜了：返回 null，让调用方退回默认端口。
 */
function readPortFile(): Pointer | null {
  const live = AGENT_DIRS.map(readPointer)
    .filter((pointer): pointer is Pointer => pointer !== null && pointer.live)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return live[0] ?? null;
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
