import { parseSync, traverse, type types } from "@babel/core";
import { createRequire } from "node:module";

interface Graph {
  dependencies: Map<string, { output: Array<{ data: { code: string } }> }>;
}

// Transforms the entries and everything they import with the Metro install and config that
// build the app, as a release bundle does. Returns each module's code by absolute path.
export async function transformWithMetro({
  configPath,
  platform,
  entries,
}: {
  configPath: string;
  platform: "android" | "desktop";
  entries: string[];
}): Promise<Map<string, string>> {
  const requireFromConfig = createRequire(configPath);
  const metro = requireFromConfig("metro") as {
    buildGraph: (config: object, options: object) => Promise<Graph>;
  };
  const config = requireFromConfig(configPath) as object;
  const graph = await metro.buildGraph(
    { ...config, cacheStores: [], maxWorkers: 1, reporter: { update() {} } },
    { entries, platform, dev: false },
  );
  return new Map(
    Array.from(graph.dependencies, ([file, module]) => [file, module.output[0]!.data.code]),
  );
}

// The enclosing function of every dependency `require` that runs when a function is called
// rather than when the module is evaluated.
export function requiresInsideFunctions(code: string): string[] {
  const ast = parseSync(code, { babelrc: false, configFile: false });
  const enclosing: string[] = [];
  // tsgo cannot compare `ParseResult` with `Node` structurally.
  traverse(ast as unknown as types.Node, {
    MemberExpression(path) {
      const { object } = path.node;
      if (object.type !== "Identifier" || object.name !== "_dependencyMap") return;
      // The outermost function is Metro's module factory.
      const fn = path.getFunctionParent();
      if (!fn?.getFunctionParent()) return;
      const { node } = fn;
      enclosing.push("id" in node && node.id ? node.id.name : "(anonymous)");
    },
  });
  return enclosing;
}
