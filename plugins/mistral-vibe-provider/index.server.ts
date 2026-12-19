import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { createMistralVibeProvider } from "./server/provider.js";
import { discover, fetchUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "mistral-vibe",
    label: "Mistral Vibe",
    icon: "icon.svg",
    providers: ["mistral-vibe"],
    input: inputSchema,
    discover: (scope) => (scope.kind === "global" ? discover() : Promise.resolve([])),
    fetch: (input) => fetchUsage(inputSchema.parse(input)),
  });
  server.registerProvider(createMistralVibeProvider());
  return () => {};
}
