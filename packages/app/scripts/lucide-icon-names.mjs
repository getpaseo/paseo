// Reads every icon name the lucide-react-native barrel exports, as the compact base-name list
// stored in src/plugins/lucide-catalog/names.ts. A base name N stands for N, `${N}Icon` and
// `Lucide${N}`.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

export function readLucideBarrel() {
  // package.json is not in the exports map; the CommonJS entry is <root>/dist/cjs/<file>.
  const root = dirname(dirname(dirname(require.resolve("lucide-react-native"))));
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const barrel = readFileSync(join(root, "dist/esm/lucide-react-native.mjs"), "utf8");
  return { version, barrel };
}

export function lucideBaseNames(barrel) {
  const all = new Set();
  for (const line of barrel.matchAll(/^export \{([^}]*)\} from '\.\/icons\//gm)) {
    for (const name of line[1].matchAll(/default as (\w+)/g)) all.add(name[1]);
  }
  const base = [...all].filter(
    (name) =>
      !(name.startsWith("Lucide") && all.has(name.slice("Lucide".length))) &&
      !(name.endsWith("Icon") && all.has(name.slice(0, -"Icon".length))),
  );
  const expanded = new Set(base.flatMap((name) => [name, `${name}Icon`, `Lucide${name}`]));
  const unreachable = [...all].filter((name) => !expanded.has(name));
  if (unreachable.length > 0) {
    throw new Error(`Lucide names the base list cannot express: ${unreachable.join(", ")}`);
  }
  return base.sort();
}
