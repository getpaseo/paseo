import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import pino from "pino";
import type { AgentClient } from "../agent/agent-sdk-types.js";
import { ClaudeAgentClient } from "../agent/providers/claude/agent.js";
import { CodexAppServerAgentClient } from "../agent/providers/codex-app-server-agent.js";
import { createTestPaseoDaemon } from "./paseo-daemon.js";

export interface CrashableDaemonOptions {
  crashBeforeTitleCommit?: string;
  /** How to start a real OpenCode. Without it the daemon offers only the scripted CLIs. */
  opencode?: { command: string[]; env: Record<string, string> };
}

/**
 * A daemon in its own process with the real provider adapters on scripted CLIs, so a test can
 * kill it as a crash would. Never targets a developer home.
 */
const root = process.argv[2];
if (!root || !process.send) throw new Error("Expected isolated test home and IPC parent");
const options = JSON.parse(process.argv[3] ?? "{}") as CrashableDaemonOptions;
if (options.crashBeforeTitleCommit !== undefined) {
  const titleField = `"title":${JSON.stringify(options.crashBeforeTitleCommit)}`;
  const run = StatementSync.prototype.run;
  StatementSync.prototype.run = function (this: StatementSync, ...params) {
    const result = Reflect.apply(run, this, params) as ReturnType<StatementSync["run"]>;
    if (
      this.sourceSQL.startsWith("INSERT INTO agent_catalog_records ") &&
      params.some((value) => typeof value === "string" && value.includes(titleField))
    ) {
      process.kill(process.pid, "SIGKILL");
    }
    return result;
  };
}
const cli = (name: string) => join(import.meta.dirname, "scripted-cli", `${name}.mjs`);
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");

const logger = pino({ level: "debug" }, pino.destination(join(root, "daemon.log")));
const agentClients: Record<string, AgentClient> = {
  claude: new ClaudeAgentClient({ logger, resolveBinary: async () => cli("claude") }),
  codex: new CodexAppServerAgentClient(logger, {
    command: { mode: "replace", argv: [process.execPath, cli("codex")] },
  }),
};
const daemon = await createTestPaseoDaemon({
  paseoHomeRoot: root,
  workDir: join(root, "work"),
  logger,
  cleanup: false,
  pluginsEnabled: true,
  plugins: {
    "scripted-plugin": {
      source: "directory",
      path: join(import.meta.dirname, "scripted-cli", "plugin"),
      enabled: true,
    },
  },
  resumeOnStartup: true,
  agentClients,
  providerOverrides: {
    "scripted-acp": {
      extends: "acp",
      label: "Scripted ACP",
      command: [process.execPath, cli("acp")],
    },
    "scripted-plugin": { command: [process.execPath, cli("acp")] },
    ...(options.opencode ? { opencode: options.opencode } : {}),
  },
});
process.send({ port: daemon.port, paseoHome: daemon.paseoHome });
process.on("message", () => {
  void daemon.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
});
