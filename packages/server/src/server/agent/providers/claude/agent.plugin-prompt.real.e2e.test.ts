import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { withTimeout } from "../../../../utils/promise-timeout.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";

const claudeBinary = process.env.PASEO_E2E_CLAUDE_PLUGIN_BIN;

test.skipIf(!claudeBinary)("streams the prompt of a Claude plugin's idle turn", async () => {
  const artifacts = path.resolve("../../.artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "claude-plugin-prompt-"));
  const pluginDir = path.join(root, "plugin");
  const prompt = "Reply with exactly SEED_REPLY.";
  const pluginPrompt = "For the plugin probe, reply with exactly PLUGIN_REPLY.";
  await mkdir(path.join(pluginDir, ".claude-plugin"), { recursive: true });
  await mkdir(path.join(pluginDir, "hooks"));
  await writeFile(
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "paseo-prompt-probe", version: "0.1.0" }),
  );
  await writeFile(
    path.join(pluginDir, "hooks", "hooks.json"),
    JSON.stringify({ modules: ["./register.ts"] }),
  );
  await writeFile(
    path.join(pluginDir, "hooks", "register.ts"),
    `export const register = (on) => {
      let scheduled = false;
      on("turn.complete", async ($, event, next) => {
        const result = await next(event);
        if (!scheduled) {
          scheduled = true;
          $.clock.after(1500, async () => {
            await $.prompt.submit({ text: ${JSON.stringify(pluginPrompt)} });
          });
        }
        return result;
      });
    };`,
  );

  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => claudeBinary!,
    runtimeSettings: {
      env: {
        CLAUDE_CONFIG_DIR: path.join(root, "claude"),
        CLAUDE_CODE_PLUGIN_DIRS: pluginDir,
      },
    },
  });
  const session = await client.createSession({ provider: "claude", cwd: root, model: "haiku" });
  const events: AgentStreamEvent[] = [];
  const done = Promise.withResolvers<void>();
  let completed = 0;
  const unsubscribe = session.subscribe((event) => {
    events.push(event);
    if (event.type === "turn_failed") {
      done.reject(new Error("Claude failed before the plugin turn completed"));
    }
    if (event.type === "turn_completed" && ++completed === 2) {
      done.resolve();
    }
  });

  try {
    await session.startTurn(prompt);
    await withTimeout(done.promise, 20_000, "Waiting for the foreground and plugin turns");
    const timeline = events.filter((event) => event.type === "timeline");
    const assistantText = timeline
      .map(({ item }) => (item.type === "assistant_message" ? item.text : ""))
      .join("");
    expect(assistantText).toContain("PLUGIN_REPLY");

    const userMessages = timeline.filter(({ item }) => item.type === "user_message");
    expect(userMessages.map(({ item }) => "text" in item && item.text)).toEqual([
      prompt,
      expect.stringContaining(pluginPrompt),
    ]);
    const pluginMessage = userMessages[1];
    expect(pluginMessage?.turnId).toBeTruthy();
    const pluginReply = timeline
      .slice(timeline.indexOf(pluginMessage) + 1)
      .map(({ item, turnId }) =>
        item.type === "assistant_message" && turnId === pluginMessage.turnId ? item.text : "",
      )
      .join("");
    expect(pluginReply).toContain("PLUGIN_REPLY");
  } finally {
    unsubscribe();
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});
