import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withTimeout } from "../../utils/promise-timeout.js";
import { compilePlugin } from "./compiler.js";

vi.mock("node:child_process", { spy: true });

it("fails an unanswered plugin compile and builds the next plugin", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-compiler-timeout-"));
  const stalledScript = path.join(directory, "stalled-compiler.cjs");
  const nextPlugin = path.join(directory, "next-plugin.ts");
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const forked = Promise.withResolvers<ChildProcess>();
  let child: ChildProcess | undefined;
  let settled: Promise<unknown> | undefined;

  try {
    await writeFile(stalledScript, 'process.on("message", () => {});');
    await writeFile(nextPlugin, 'export default () => "next plugin loaded";');
    vi.mocked(fork).mockImplementationOnce((_entry, args, options) => {
      const worker = actual.fork(stalledScript, args, { ...options, execArgv: [] });
      forked.resolve(worker);
      return worker;
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let failure: unknown;
    settled = compilePlugin({ client: null, server: nextPlugin }).catch((error: unknown) => {
      failure = error;
    });
    child = await forked.promise;
    const exited = once(child, "exit");

    await vi.advanceTimersByTimeAsync(29_999);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toMatchObject({
      name: "PluginCompileTimeoutError",
      message: "Plugin compilation timed out after 30 seconds",
    });

    vi.useRealTimers();
    await withTimeout(exited, 8_000, "Timed-out compiler worker did not exit");
    const bundles = await compilePlugin({ client: null, server: nextPlugin });
    expect(bundles.serverBundle).toContain("next plugin loaded");
  } finally {
    vi.useRealTimers();
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await settled;
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
