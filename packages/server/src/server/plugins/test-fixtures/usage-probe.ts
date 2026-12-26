import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Lists usage, keeping what `onReport` heard apart from the result. Runs unchanged in a test and
 * inside a server plugin, so every plugin context is held to the same call.
 */
export async function probeUsage(paseo: Pick<PluginServerContext["paseo"], "usage">) {
  const heard: string[] = [];
  let listed: string[] = [];
  let error = "";
  try {
    const { reports } = await paseo.usage.list({
      onReport: (entry) => heard.push(entry.id),
      // A reply the host drops must fail here rather than after the default minute.
      timeoutMs: 15_000,
    });
    listed = reports.map((entry) => entry.id);
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
  }
  return { listed: listed.sort().join(","), heard: heard.sort().join(","), error };
}
