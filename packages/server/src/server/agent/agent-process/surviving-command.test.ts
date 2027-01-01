import { writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import {
  resumeSurvivingCommands,
  runningCommands,
  runSurvivingCommand,
} from "./surviving-command.js";

describe.runIf(process.platform !== "win32")("a command that outlives its daemon", () => {
  let root: string;
  let directory: string;

  beforeEach(async () => {
    root = await createTempDir("surviving-command-", { cleanup: "manual" });
    directory = path.join(root, "commands");
  });

  afterEach(() => removeTempDir(root));

  function run(script: string, outputByteLimit: number | null = null) {
    return runSurvivingCommand(directory, {
      command: "sh",
      args: ["-c", script],
      options: { cwd: root },
      outputByteLimit,
    });
  }

  test("is found again with all its output and its exit code", async () => {
    const started = await run(
      "echo one; until [ -e go ]; do sleep 0.01; done; echo two >&2; exit 3",
    );
    started.output.resume();
    expect(await runningCommands(directory)).toHaveLength(1);

    const [found] = await resumeSurvivingCommands(directory);
    const output = text(found!.output);
    await writeFile(path.join(root, "go"), "");

    expect(await found!.exited).toEqual({ exitCode: 3, signal: null });
    expect(await output).toBe("one\ntwo\n");
    expect({ id: found!.id, truncated: found!.truncated }).toEqual({
      id: started.id,
      truncated: false,
    });
    expect(await runningCommands(directory)).toEqual([]);
  });

  test("ended while no daemon ran", async () => {
    const started = await run("printf 'long output'; exit 1", 6);
    started.output.resume();
    await started.exited;

    const [found] = await resumeSurvivingCommands(directory);
    expect(await text(found!.output)).toBe("output");
    expect(await found!.exited).toEqual({ exitCode: 1, signal: null });
    expect(found!.truncated).toBe(true);
  });

  test("is gone once released", async () => {
    const started = await run("true");
    started.output.resume();
    await started.exited;
    await started.release();
    expect(await resumeSurvivingCommands(directory)).toEqual([]);
  });

  test("reports a working directory that does not exist", async () => {
    const started = await runSurvivingCommand(directory, {
      command: "true",
      args: [],
      options: { cwd: path.join(root, "missing") },
      outputByteLimit: null,
    });
    started.output.resume();
    await expect(started.exited).rejects.toMatchObject({ code: "ENOENT" });
    expect(await resumeSurvivingCommands(directory)).toEqual([]);
  });
});
