import { Command } from "commander";
import { expect, it } from "vitest";
import { runModeCommand } from "./mode.js";

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

it("needs a mode unless --list is given", async () => {
  await expect(
    runModeCommand("agent-1", undefined, { daemonTarget }, new Command()),
  ).rejects.toMatchObject({ code: "MISSING_ARGUMENT" });
});
