import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createFreehandProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createFreehandProvider());
  return () => {};
}
