import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

/** Its agents are the scripted ACP CLI, which the daemon's config names as the command. */
export default function contribute(server: PluginServerContext) {
  server.registerProvider(
    runAcpProvider({
      id: "scripted-plugin",
      label: "Scripted plugin",
      command: ["scripted-acp"],
      acpOptions: { deferTurnOnRunningTools: { settleDelayMs: 100 } },
    }),
  );
  return () => {};
}
