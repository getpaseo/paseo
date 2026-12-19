import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createMistralVibeProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createMistralVibeProvider());
  return () => {};
}
