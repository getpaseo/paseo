import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Metafile } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { runDesktopStartup } from "./desktop-startup";

const desktopSrcDir = path.dirname(fileURLToPath(import.meta.url));

function collectStaticInputs(metafile: Metafile, outputKey: string): string[] {
  const visited = new Set<string>();
  const collected = new Set<string>();
  const queue = [outputKey];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const output = metafile.outputs[current];
    if (!output) continue;
    for (const input of Object.keys(output.inputs)) collected.add(input);
    for (const imp of output.imports) {
      if (imp.kind === "dynamic-import") continue;
      if (imp.external) {
        collected.add(imp.path);
        continue;
      }
      queue.push(imp.path);
    }
  }
  return [...collected];
}

describe("desktop startup", () => {
  it("runs CLI passthrough before GUI login-shell env inheritance", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return true;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli"]);
  });

  it("keeps login-shell env inheritance on normal GUI startup", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return false;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli", "env", "gui"]);
  });

  it("does not route open-project launches through CLI passthrough", async () => {
    const runCliPassthroughIfRequested = vi.fn(async () => true);
    const calls: string[] = [];

    await runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested,
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(runCliPassthroughIfRequested).not.toHaveBeenCalled();
    expect(calls).toEqual(["env", "gui"]);
  });

  it("main entry does not statically pull heavy updater, tunnel, protocol, or zod graphs", async () => {
    const result = await build({
      entryPoints: { main: path.join(desktopSrcDir, "main.ts") },
      outdir: path.join(desktopSrcDir, "../.tmp-startup-boundary"),
      bundle: true,
      splitting: true,
      format: "esm",
      platform: "node",
      target: "node22",
      write: false,
      metafile: true,
      external: [
        "electron",
        "bufferutil",
        "utf-8-validate",
        "@getpaseo/server/*",
        "@getpaseo/client/*",
      ],
      logLevel: "silent",
    });
    const entryOutputKey = Object.keys(result.metafile.outputs).find((key) =>
      key.endsWith("/main.js"),
    );
    expect(entryOutputKey).toBeDefined();
    const staticInputs = collectStaticInputs(result.metafile, entryOutputKey!);
    const forbidden = staticInputs.filter((input) =>
      /(?:node_modules\/zod\/|node_modules\/electron-updater\/|@getpaseo\/server\/daemon-control|@getpaseo\/client\/|packages\/protocol\/.*\/messages|tunnel-transport)/.test(
        input,
      ),
    );
    expect(forbidden).toEqual([]);
  }, 30_000);
});
