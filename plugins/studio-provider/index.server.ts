import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createStudioProvider } from "./server/provider.js";

export default function contribute(server: Pick<PluginServerContext, "registerProvider">) {
  server.registerProvider(createStudioProvider());
  return () => {};
}
