import type { PluginServerContext } from "@getpaseo/plugin/server";
import { OmpUsageSource } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  const source = new OmpUsageSource();
  server.registerUsageSource(source.registration());
  return () => {};
}
