import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listFindings, readOutline } from "./server/files";
import { findingsRpc, outlineRpc } from "./shared/files";

export default function contribute(server: PluginServerContext) {
  server.handle(findingsRpc, listFindings);
  server.handle(outlineRpc, readOutline);
  return () => {};
}
