import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createSyntheticSource } from "./server/source";
export default function contribute(server: PluginServerContext) {
  server.registerAuthenticationSource(createSyntheticSource());
  return () => {};
}
