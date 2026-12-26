import type { Metafile } from "esbuild";

/** Collect static module inputs and external imports reachable from an esbuild entry output. */
export function collectStaticImportGraph(
  metafile: Metafile,
  entryOutputKey: string,
): { inputs: string[]; externals: string[] } {
  const visitedOutputs = new Set<string>();
  const inputs = new Set<string>();
  const externals = new Set<string>();
  const queue = [entryOutputKey];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    if (visitedOutputs.has(current)) continue;
    visitedOutputs.add(current);
    const output = metafile.outputs[current];
    if (!output) continue;
    for (const input of Object.keys(output.inputs)) {
      inputs.add(input);
    }
    for (const imp of output.imports) {
      if (imp.kind === "dynamic-import") continue;
      if (imp.external) {
        externals.add(imp.path);
      } else {
        queue.push(imp.path);
      }
    }
  }

  return { inputs: [...inputs], externals: [...externals] };
}
