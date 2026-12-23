import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerConsumer } from "./server/consumer";
export default function contribute(server: PluginServerContext) {
  return registerConsumer(server);
}
