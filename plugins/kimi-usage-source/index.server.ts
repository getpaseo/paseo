import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { fetchUsage, discover, discoverSession } from "./server/usage.js";
import { createKimiCodeProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "kimi",
    label: "Kimi",
    icon: "icon.svg",
    providers: ["kimi"],
    locatorEnvKeys: ["KIMI_CODE_HOME"],
    input: inputSchema,
    discover: (scope) => (scope.kind === "global" ? discover() : discoverSession(scope)),
    fetch: fetchUsage,
  });
  const provider = createKimiCodeProvider();
  server.registerProvider(provider);
  return async () => {
    await provider.dispose();
  };
}
