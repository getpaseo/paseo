import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createHooksCommand, runHooksCommand } from "./hooks.js";

describe("paseo hooks (deprecated compat no-op)", () => {
  it("exits cleanly without importing server code or making network calls", async () => {
    const source = readFileSync(new URL("./hooks.ts", import.meta.url), "utf8");
    expect(source).not.toContain("@getpaseo/server");
    expect(source).not.toContain("fetch");

    const stdoutWrite = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(runHooksCommand()).resolves.toBeUndefined();
      await expect(
        createHooksCommand().parseAsync(["node", "hooks", "claude", "Stop"]),
      ).resolves.toBeDefined();
      expect(stdoutWrite).not.toHaveBeenCalled();
      expect(stderrWrite).not.toHaveBeenCalled();
    } finally {
      stdoutWrite.mockRestore();
      stderrWrite.mockRestore();
    }
  });

  it("also accepts invocations with missing arguments", async () => {
    await expect(createHooksCommand().parseAsync(["node", "hooks"])).resolves.toBeDefined();
  });
});
