import { pathToFileURL } from "node:url";
import type { CliInvocation } from "@getpaseo/cli/dist/classify.js";
import { resolvePassthroughCliEntrypoint } from "./entrypoints.js";

const DESKTOP_CLI_ENV = "PASEO_DESKTOP_CLI";

export type PassthroughCliRunner = (argv: string[]) => Promise<number>;

export function resolvePassthroughCliArgs(input: {
  launch: CliInvocation;
  forceCli: boolean;
}): string[] | null {
  if (input.launch.kind !== "cli") {
    return null;
  }
  return input.forceCli || input.launch.argv.length > 0 ? input.launch.argv : null;
}

export function resolvePassthroughCliArgsFromLaunch(launch: CliInvocation): string[] | null {
  return resolvePassthroughCliArgs({ launch, forceCli: process.env[DESKTOP_CLI_ENV] === "1" });
}

async function importPassthroughCliRunner(): Promise<PassthroughCliRunner> {
  const entrypoint = resolvePassthroughCliEntrypoint();
  const imported = (await import(pathToFileURL(entrypoint).href)) as {
    runCli?: unknown;
  };
  if (typeof imported.runCli !== "function") {
    throw new Error(`Passthrough CLI entrypoint did not export runCli: ${entrypoint}`);
  }
  return imported.runCli as PassthroughCliRunner;
}

export async function runPassthroughCli(
  args: string[],
  options: { runCli?: PassthroughCliRunner } = {},
): Promise<number> {
  const runCli = options.runCli ?? (await importPassthroughCliRunner());
  return await runCli(args);
}
