import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createLoginOnlySource, createSyntheticSource } from "./server/source";
export default function contribute(server: PluginServerContext) {
  server.registerAuthenticationSource(createSyntheticSource());
  server.registerAuthenticationSource(createLoginOnlySource());
  return () => {};
}
