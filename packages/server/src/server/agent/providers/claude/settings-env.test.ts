import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readClaudeSettingsEnv } from "./settings-env.js";

const createdDirs: string[] = [];

afterEach(async () => {
  await Promise.all(createdDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  createdDirs.length = 0;
});

async function createConfigDir(settings?: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-settings-env-"));
  createdDirs.push(dir);
  if (settings !== undefined) {
    await fs.writeFile(path.join(dir, "settings.json"), settings);
  }
  return dir;
}

describe("readClaudeSettingsEnv", () => {
  it("returns the string entries of the top-level env block", async () => {
    const configDir = await createConfigDir(
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://ccswitch.example",
          ANTHROPIC_AUTH_TOKEN: "token",
          CLAUDE_CODE_SUBAGENT_MODEL: "glm-5.2",
          NUMERIC: 42,
          NESTED: { value: "x" },
        },
        skills: ["host-only"],
      }),
    );
    await expect(readClaudeSettingsEnv({}, configDir)).resolves.toEqual({
      ANTHROPIC_BASE_URL: "https://ccswitch.example",
      ANTHROPIC_AUTH_TOKEN: "token",
      CLAUDE_CODE_SUBAGENT_MODEL: "glm-5.2",
    });
  });

  it("reads from CLAUDE_CONFIG_DIR when no directory is passed", async () => {
    const configDir = await createConfigDir(JSON.stringify({ env: { A: "1" } }));
    await expect(readClaudeSettingsEnv({ CLAUDE_CONFIG_DIR: configDir })).resolves.toEqual({
      A: "1",
    });
  });

  it.each([
    ["a missing file", undefined],
    ["invalid JSON", "{ not json"],
    ["a non-object document", "[]"],
    ["a non-object env block", JSON.stringify({ env: ["A=1"] })],
  ])("reads no overrides from %s", async (_label, contents) => {
    const configDir = await createConfigDir(contents);
    await expect(readClaudeSettingsEnv({}, configDir)).resolves.toEqual({});
  });
});
