import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

const APP_DIR = path.resolve(import.meta.dirname, "../..");
const read = (file: string) => readFileSync(path.join(APP_DIR, file), "utf8");

describe("GPUI app entry", () => {
  test("starts the plugin catalog sync like the Expo entry, or no plugin ever loads", () => {
    for (const entry of ["index.ts", "gpui/index.js"]) {
      expect(read(entry), entry).toMatch(/^startAppPluginCatalogSync\(\);$/m);
    }
  });
});
