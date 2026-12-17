import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createRoderProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createRoderProvider());
  return () => {};
}
