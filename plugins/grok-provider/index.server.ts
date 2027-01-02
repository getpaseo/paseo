import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createGrokProvider } from "./server/provider.js";
import { createGrokUsageSource } from "./server/usage-source.js";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource(createGrokUsageSource());
  server.registerProvider(createGrokProvider());
  return () => {};
}
