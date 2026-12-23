import type {
  ProviderInstanceContext,
  ResolvedDirectoryField,
} from "@getpaseo/plugin/server/provider";
import os from "node:os";
import path from "node:path";

/** The Codex home a process with this environment uses. Codex reads an empty `CODEX_HOME` as unset. */
export function resolveCodexHomeDir(env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

/** Keep an explicit empty override distinct so launch can reject it without blocking Settings. */
export function codexInstanceHome({
  env,
  directories,
}: Pick<ProviderInstanceContext, "env" | "directories">): ResolvedDirectoryField | undefined {
  return env.CODEX_HOME === undefined
    ? directories.codexHome
    : { mode: "custom", path: env.CODEX_HOME };
}
