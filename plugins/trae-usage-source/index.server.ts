import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { discover, fetchUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "trae",
    label: "Trae",
    icon: "icon.svg",
    providers: ["traecli"],
    input: inputSchema,
    discover,
    fetch: fetchUsage,
  });
  return () => {};
}
