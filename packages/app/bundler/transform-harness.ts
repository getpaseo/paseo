import { parseSync, traverse, type types } from "@babel/core";
import { createRequire } from "node:module";
import path from "node:path";

interface Graph {
  dependencies: Map<string, { output: Array<{ data: { code: string } }> }>;
}

const RELAY_DIR = path.resolve(import.meta.dirname, "../../relay");
const requireFromRelay = createRequire(path.join(RELAY_DIR, "package.json"));
const CIPHER_STATE = path.join(RELAY_DIR, "src/noise/cipher-state.ts");

// Transforms the relay's crypto and everything it imports with the Metro install and config
// that build the app, as a release bundle does.
export async function transformRelayCrypto({
  configPath,
  platform,
}: {
  configPath: string;
  platform: "android" | "desktop";
}) {
  const requireFromConfig = createRequire(configPath);
  const metro = requireFromConfig("metro") as {
    buildGraph: (config: object, options: object) => Promise<Graph>;
  };
  const config = requireFromConfig(configPath) as object;
  const graph = await metro.buildGraph(
    { ...config, cacheStores: [], maxWorkers: 1, reporter: { update() {} } },
    {
      entries: [
        CIPHER_STATE,
        requireFromRelay.resolve("@noble/curves/ed25519.js"),
        requireFromRelay.resolve("@noble/hashes/sha2.js"),
        requireFromRelay.resolve("@noble/hashes/hmac.js"),
      ],
      platform,
      dev: false,
    },
  );
  const modules = new Map(
    Array.from(graph.dependencies, ([file, module]) => [file, module.output[0]!.data.code]),
  );
  const noble = Array.from(modules)
    .filter(([file]) => file.includes("@noble"))
    .map(([file, code]) => {
      const name = file.split(path.sep).join("/").split("@noble/")[1]!;
      return [name, requiresInsideFunctions(code)] as const;
    });

  return {
    nobleModules: noble.map(([file]) => file),
    noblePerCallRequires: Object.fromEntries(noble.filter(([, calls]) => calls.length > 0)),
    // The relay's cipher calls its `@noble` import from inside methods, so it shows that
    // inline requires is still on and that this harness still recognizes an inlined require.
    controlPerCallRequires: requiresInsideFunctions(modules.get(CIPHER_STATE)!),
  };
}

// The enclosing function of every `require` that runs when a function is called rather than
// when the module is evaluated.
function requiresInsideFunctions(code: string): string[] {
  const ast = parseSync(code, { babelrc: false, configFile: false })!;
  // Metro wraps a module in `__d(factory)`; the factory's second to fourth parameters are
  // `require` and the two import helpers, whatever they are named.
  const [statement] = ast.program.body;
  const wrapper = statement?.type === "ExpressionStatement" ? statement.expression : null;
  const factory = wrapper?.type === "CallExpression" ? wrapper.arguments[0] : null;
  if (factory?.type !== "FunctionExpression") throw new Error("Not a Metro module");
  const requireNames = new Set(
    factory.params.slice(1, 4).map((param) => (param.type === "Identifier" ? param.name : "")),
  );
  const enclosing: string[] = [];
  // tsgo cannot compare `ParseResult` with `Node` structurally.
  traverse(ast as unknown as types.Node, {
    CallExpression(call) {
      const { callee } = call.node;
      if (callee.type !== "Identifier" || !requireNames.has(callee.name)) return;
      const fn = call.getFunctionParent()?.node;
      if (!fn || fn === factory) return;
      enclosing.push("id" in fn && fn.id ? fn.id.name : "(anonymous)");
    },
  });
  return enclosing;
}
