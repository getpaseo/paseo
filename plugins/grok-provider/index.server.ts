import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createGrokProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createGrokProvider());
  return () => {};
}
