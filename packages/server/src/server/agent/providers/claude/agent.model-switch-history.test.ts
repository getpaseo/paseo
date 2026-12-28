import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { AgentManager } from "../../agent-manager.js";
import { createStoredAgentTimeline } from "../../timeline/index.js";
import { openTestTimelineDatabase } from "../../timeline/testing.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDirSync } from "./project-dir.js";
import type { ClaudeQueryFactory, ClaudeQueryInput } from "./query.js";

/**
 * Claude Code journals what it does into `<sessionId>.jsonl`. A model switch through the SDK
 * (`query.setModel`) is recorded as a `/model` slash command, exactly as Claude Code 2.1.337
 * wrote it, even though no one sent that command as a prompt. Reload agent replays the
 * transcript and must still recognise the turns Paseo already shows.
 */

const SESSION_ID = "model-switch-session";

let tempRoot: string;
let cwd: string;
let configDir: string;

function transcriptPath(): string {
  return path.join(claudeProjectDirSync(cwd, { configDir }), `${SESSION_ID}.jsonl`);
}

function journal(entry: Record<string, unknown>): void {
  appendFileSync(transcriptPath(), `${JSON.stringify(entry)}\n`);
}

/** A query that journals like Claude Code: prompts as user turns, `setModel` as a `/model` command. */
function claudeCodeQuery(input: ClaudeQueryInput) {
  const outbox: unknown[] = [];
  const inbox = input.prompt as AsyncIterable<{
    uuid?: string;
    message: { content: string | { text: string }[] };
  }>;
  let wake: (() => void) | undefined;
  let closed = false;
  void (async () => {
    for await (const prompt of inbox) {
      const content = prompt.message.content;
      const text =
        typeof content === "string" ? content : content.map((block) => block.text).join("");
      journal({
        type: "user",
        uuid: prompt.uuid,
        message: { role: "user", content: text },
      });
      journal({
        type: "assistant",
        uuid: `reply-${prompt.uuid}`,
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
      });
      // The session announces the submitted prompt on the next macrotask, as the SDK reply is not
      // immediate either.
      await new Promise((resolve) => setTimeout(resolve, 5));
      outbox.push(
        {
          type: "assistant",
          uuid: `reply-${prompt.uuid}`,
          message: { content: "ok" },
        },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      );
      wake?.();
    }
  })();
  return {
    async next() {
      if (outbox.length === 0 && !closed) await new Promise<void>((r) => (wake = r));
      const value = outbox.shift();
      return value ? { done: false, value } : { done: true, value: undefined };
    },
    close() {
      closed = true;
      wake?.();
    },
    async return() {
      closed = true;
      return { done: true, value: undefined };
    },
    async setModel(model?: string) {
      journal({
        type: "user",
        uuid: "caveat",
        isMeta: true,
        message: {
          role: "user",
          content: "<local-command-caveat>Caveat: ...</local-command-caveat>",
        },
      });
      journal({
        type: "user",
        uuid: "command",
        noCommandRan: true,
        message: {
          role: "user",
          content: `<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>${model}</command-args>`,
        },
      });
      journal({
        type: "user",
        uuid: "stdout",
        message: {
          role: "user",
          content: `<local-command-stdout>Set model to \`${model}\`</local-command-stdout>`,
        },
      });
    },
    async setPermissionMode() {},
    async applyFlagSettings() {},
    async supportedCommands() {
      return [];
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

beforeEach(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), "claude-model-switch-"));
  cwd = path.join(tempRoot, "repo");
  configDir = path.join(tempRoot, "claude-config");
  mkdirSync(cwd, { recursive: true });
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempRoot, { recursive: true, force: true });
});

test("Reload agent still matches Paseo's turns after the model was switched in between", async () => {
  mkdirSync(path.dirname(transcriptPath()), { recursive: true });
  writeFileSync(
    transcriptPath(),
    [
      { type: "user", uuid: "u1", message: { role: "user", content: "first" } },
      {
        type: "assistant",
        uuid: "a1",
        message: { role: "assistant", content: "first reply" },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  const client = new ClaudeAgentClient({
    logger: pino({ level: "silent" }),
    queryFactory: ((input: ClaudeQueryInput) =>
      claudeCodeQuery(input)) as unknown as ClaudeQueryFactory,
    resolveBinary: async () => process.execPath,
    resolveVersion: async () => "2.1.337",
  });
  const manager = new AgentManager({
    clients: { claude: client },
    logger: pino({ level: "silent" }),
    timeline: createStoredAgentTimeline(openTestTimelineDatabase()),
  });
  const agentId = "00000000-0000-4000-8000-000000000012";
  await manager.resumeAgentFromPersistence(
    { provider: "claude", sessionId: SESSION_ID },
    { cwd },
    agentId,
  );
  try {
    await manager.runAgent(agentId, "second");
    await manager.applyAgentConfig(agentId, { modelId: "claude-sonnet-5-5" });
    await manager.runAgent(agentId, "third");

    // Reload agent: reopen the session from disk, then compare its history with Paseo's.
    await manager.reloadAgentSession(agentId, undefined, {
      rehydrateFromDisk: true,
    });
    expect(await manager.reconcileProviderHistory(agentId)).toEqual({
      kind: "unchanged",
    });
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
  }
});
