import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  lucideBaseNames,
  readLucideBarrel,
  readLucideIcons,
  renderGpuiLucideCatalog,
  renderLucideCatalog,
  renderLucideIconTable,
} from "../../../scripts/lucide-icon-names.mjs";
import { isLucideIconName } from ".";
import { LUCIDE_BASE_NAMES } from "./names";

const require = createRequire(import.meta.url);
const CATALOG_PATH = new URL("./catalog.ts", import.meta.url);
const GPUI_CATALOG_PATH = new URL("./catalog.gpui.ts", import.meta.url);
const RUST_ICON_TABLE_PATH = new URL(
  "../../../gpui/lucide-icon/desktop/data/lucide-icons.zlib",
  import.meta.url,
);

function loadRealCatalogWithFakeRequire() {
  const source = readFileSync(CATALOG_PATH, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const required: string[] = [];
  const exports: Record<string, unknown> = {};
  const module = { exports };
  const fakeRequire = (id: string) => {
    required.push(id);
    if (id.startsWith("lucide-react-native/icons/")) {
      return { __esModule: true, default: () => id };
    }
    return require(id);
  };
  new Function("exports", "require", "module", outputText)(exports, fakeRequire, module);
  return {
    required,
    exports: module.exports as { loadLucideIcon?: (name: string) => unknown },
  };
}

describe("Lucide icon names", () => {
  it("match the installed lucide-react-native; regenerate with npm run generate:lucide-icon-names", () => {
    expect(LUCIDE_BASE_NAMES.split(" ")).toEqual(lucideBaseNames(readLucideBarrel().barrel));
  });

  it("keep catalog.ts in sync with the installed lucide-react-native barrel", () => {
    const { version, barrel } = readLucideBarrel();
    expect(readFileSync(CATALOG_PATH, "utf8")).toBe(renderLucideCatalog(version, barrel));
  });

  it("keep catalog.gpui.ts in sync with the installed lucide-react-native barrel without icon requires", () => {
    const { version, barrel } = readLucideBarrel();
    const source = readFileSync(GPUI_CATALOG_PATH, "utf8");
    expect(source).toBe(renderGpuiLucideCatalog(version, barrel));
    expect(source).not.toMatch(/lucide-react-native\/icons\//);

    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    });
    const createdSlugs: string[] = [];
    const exports: Record<string, unknown> = {};
    const module = { exports };
    const fakeRequire = (id: string) => {
      if (id === "@paseo/gpui-lucide-icon") {
        return {
          createGpuiLucideIcon: (data: { name: string }) => {
            createdSlugs.push(data.name);
            return () => data.name;
          },
        };
      }
      if (id === "./names") {
        return { LUCIDE_BASE_NAMES };
      }
      return require(id);
    };
    new Function("exports", "require", "module", outputText)(exports, fakeRequire, module);

    const load = exports.loadLucideIcon as (name: string) => (() => string) | null;
    expect(load("NotAnIcon")).toBeNull();
    expect(createdSlugs).toEqual([]);

    const settings = load("Settings");
    expect(settings?.()).toBe("settings");
    expect(load("Settings")).toBe(settings);

    const alertCircle = load("AlertCircle");
    const circleAlert = load("CircleAlert");
    expect(alertCircle?.()).toBe("circle-alert");
    expect(circleAlert).toBe(alertCircle);
    expect(load("Loader2")?.()).toBe("loader-circle");
    expect(load("Grid")?.()).toBe("grid-3x3");
    expect(load("Grid2x2")?.()).toBe("grid-2x2");
    expect(createdSlugs).toEqual([
      "settings",
      "circle-alert",
      "loader-circle",
      "grid-3x3",
      "grid-2x2",
    ]);
  });

  it("resolves every Lucide base name through catalog.gpui.ts and the real factory to a valid icon in lucide-icons.zlib", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { useLucideContext } = await import("lucide-react-native/context");
    const { createLucideIconFactory } = await import("../../../gpui/lucide-icon/src/create-icon");

    const tableNames = new Set(
      inflateSync(readFileSync(RUST_ICON_TABLE_PATH))
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => line.split("\t")[0]),
    );

    const renderedIconNames: string[] = [];
    const NativeIconView = (props: { iconName: string }) => {
      renderedIconNames.push(props.iconName);
      return null;
    };
    const createGpuiLucideIcon = createLucideIconFactory({
      NativeIconView: NativeIconView as never,
      useLucideContext,
      flattenStyle: () => undefined,
    });

    const source = readFileSync(GPUI_CATALOG_PATH, "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    });
    const exports: Record<string, unknown> = {};
    const module = { exports };
    const fakeRequire = (id: string) => {
      if (id === "@paseo/gpui-lucide-icon") return { createGpuiLucideIcon };
      if (id === "./names") return { LUCIDE_BASE_NAMES };
      return require(id);
    };
    new Function("exports", "require", "module", outputText)(exports, fakeRequire, module);
    const load = exports.loadLucideIcon as (name: string) => React.ComponentType | null;

    const allBaseNames = LUCIDE_BASE_NAMES.split(" ");
    const misses: Array<[string, string | null]> = [];
    for (const baseName of allBaseNames) {
      const IconComponent = load(baseName);
      if (!IconComponent) {
        misses.push([baseName, null]);
        continue;
      }
      renderedIconNames.length = 0;
      renderToStaticMarkup(React.createElement(IconComponent));
      const finalSlug = renderedIconNames[0] ?? null;
      if (!finalSlug || !tableNames.has(finalSlug)) {
        misses.push([baseName, finalSlug]);
      }
    }
    expect(misses).toEqual([]);
  });

  it("keep the compressed GPUI Rust Lucide icon table in sync with lucide-react-native", () => {
    const { icons } = readLucideIcons();
    const decompressed = inflateSync(readFileSync(RUST_ICON_TABLE_PATH)).toString("utf8");
    expect(decompressed).toBe(renderLucideIconTable(icons));
    expect(icons.length).toBeGreaterThanOrEqual(1800);
  });

  it("never imports the lucide-react-native barrel and loads only the requested icon", () => {
    const source = readFileSync(CATALOG_PATH, "utf8");
    expect(source).not.toMatch(/import\s+\*\s+as\s+\w+\s+from\s+["']lucide-react-native["']/);

    const { required, exports } = loadRealCatalogWithFakeRequire();
    expect(required).toEqual([]);
    expect(typeof exports.loadLucideIcon).toBe("function");

    const load = exports.loadLucideIcon!;
    expect(load("NotAnIcon")).toBeNull();
    expect(required).toEqual([]);

    const settings = load("Settings") as () => string;
    expect(settings()).toBe("lucide-react-native/icons/settings");
    expect(required).toEqual(["lucide-react-native/icons/settings"]);

    const alertCircle = load("AlertCircle") as () => string;
    const circleAlert = load("CircleAlert") as () => string;
    expect(alertCircle()).toBe("lucide-react-native/icons/circle-alert");
    expect(circleAlert()).toBe("lucide-react-native/icons/circle-alert");
    expect([...new Set(required)]).toEqual([
      "lucide-react-native/icons/settings",
      "lucide-react-native/icons/circle-alert",
    ]);
  });

  it("accept an icon under each of its exported spellings", () => {
    expect(["Settings", "SettingsIcon", "LucideSettings", "Loader2"].every(isLucideIconName)).toBe(
      true,
    );
  });

  it("reject what the barrel exports besides icons", () => {
    expect(
      ["Icon", "createLucideIcon", "LucideProvider", "useLucideContext", "settings", ""].some(
        isLucideIconName,
      ),
    ).toBe(false);
  });
});
