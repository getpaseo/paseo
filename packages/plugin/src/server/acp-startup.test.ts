import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAcpProvider } from "./acp.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

async function writeScript(source: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-acp-startup-test-"));
  temporaryDirectories.push(directory);
  const scriptPath = path.join(directory, "agent.cjs");
  await writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

describe("ACP startup early-exit diagnostics", () => {
  it("surfaces exit code and startup stderr when the subprocess exits before initialize", async () => {
    const script = await writeScript(`
      process.stderr.write("missing required config flag\\n");
      process.exit(2);
    `);
    const registration = runAcpProvider({
      id: "startup-fail",
      label: "Startup Fail",
      command: [process.execPath, script],
    });

    await expect(
      registration.connect({ versions: [1], capabilities: [] }),
    ).rejects.toThrow(/exit code 2.*missing required config flag/u);
  });

  it("surfaces exit code cleanly when the subprocess exits early with empty stderr", async () => {
    const script = await writeScript(`
      process.exit(3);
    `);
    const registration = runAcpProvider({
      id: "startup-empty-stderr",
      label: "Startup Empty Stderr",
      command: [process.execPath, script],
    });

    await expect(
      registration.connect({ versions: [1], capabilities: [] }),
    ).rejects.toThrow(/exited before initialization \(exit code 3\)$/u);
  });

  it("surfaces termination signal when the subprocess is killed before initialize", async () => {
    const script = await writeScript(`
      process.stderr.write("shutting down\\n");
      process.kill(process.pid, "SIGTERM");
    `);
    const registration = runAcpProvider({
      id: "startup-signal",
      label: "Startup Signal",
      command: [process.execPath, script],
    });

    await expect(
      registration.connect({ versions: [1], capabilities: [] }),
    ).rejects.toThrow(/signal SIGTERM.*shutting down/u);
  });

  it("bounds captured startup stderr when the subprocess floods stderr before exiting", async () => {
    const script = await writeScript(`
      process.stderr.write("A".repeat(20_000) + "TAIL_MARKER");
      process.exit(1);
    `);
    const registration = runAcpProvider({
      id: "startup-bounded-stderr",
      label: "Startup Bounded Stderr",
      command: [process.execPath, script],
    });

    let caught: Error | null = null;
    try {
      await registration.connect({ versions: [1], capabilities: [] });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught!.message).toContain("exit code 1");
    expect(caught!.message).not.toContain("TAIL_MARKER");
    expect(caught!.message.length).toBeLessThan(4_500);
  });
});
