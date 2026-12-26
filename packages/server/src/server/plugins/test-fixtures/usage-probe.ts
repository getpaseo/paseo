import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Lists usage, keeping what `onReport` heard apart from the result. Runs unchanged in a test and
 * inside a server plugin, so every plugin context is held to the same call.
 */
export async function probeUsage(paseo: Pick<PluginServerContext["paseo"], "usage">) {
  const heard: string[] = [];
  let list: string;
  try {
    const { reports } = await paseo.usage.list({
      onReport: (entry) => heard.push(entry.id),
      // A reply the host drops must fail here rather than after the default minute.
      timeoutMs: 15_000,
    });
    list = reports
      .map((entry) => `${entry.id}=${entry.report.status}`)
      .sort()
      .join(",");
  } catch (error) {
    list = error instanceof Error ? error.message : String(error);
  }
  return { list, heard: heard.sort().join(",") };
}
