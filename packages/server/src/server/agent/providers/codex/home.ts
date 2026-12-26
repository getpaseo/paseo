import type { ProviderInstanceContext } from "@getpaseo/plugin/server/provider";
import { selectInstanceHome } from "../../provider-instances/index.js";
import os from "node:os";
import path from "node:path";

/** The Codex home a process with this environment uses. Codex reads an empty `CODEX_HOME` as unset. */
export function resolveCodexHomeDir(env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

export function codexInstanceHome(context: Pick<ProviderInstanceContext, "env" | "directories">) {
  return selectInstanceHome(context, "CODEX_HOME", context.directories.codexHome);
}
