import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { createCodexKeyringLogins } from "./server/keyring-login.js";
import { discover, fetchUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  const keyring = createCodexKeyringLogins();
  server.registerUsageSource({
    id: "codex",
    label: "Codex",
    icon: "icon.svg",
    provider: "codex",
    providers: ["codex", "opencode", "pi"],
    locatorEnvKeys: ["CODEX_HOME", "OPENCODE_DB", "PI_CODING_AGENT_DIR"],
    input: inputSchema,
    discover: (scope) => discover(scope, { keyring }),
    fetch: (input) => fetchUsage(inputSchema.parse(input), fetch, { keyring }),
  });
  return () => {};
}
