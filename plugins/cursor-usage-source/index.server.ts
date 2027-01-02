import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { fetchUsage, discover, discoverSession } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "cursor",
    label: "Cursor",
    icon: "icon.svg",
    provider: "cursor",
    providers: ["cursor"],
    locatorEnvKeys: ["AGENT_CLI_CREDENTIAL_STORE", "CURSOR_CONFIG_DIR"],
    input: inputSchema,
    discover: (scope) =>
      scope.kind === "global" ? discover({ launchEnv: scope.launch?.env }) : discoverSession(scope),
    fetch: fetchUsage,
  });
  return () => {};
}
