import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { resolvePaseoHome } from "./paseo-home.js";
describe("resolvePaseoHome", () => {
  test.each([
    ["unset", {}],
    ["empty", { PASEO_HOME: "" }],
    ["whitespace", { PASEO_HOME: " \t\n " }],
  ])("uses the default home when PASEO_HOME is %s", (_label, env) => {
    expect(resolvePaseoHome(env)).toBe(path.join(homedir(), ".paseo"));
  });

  test("resolves an explicit relative PASEO_HOME against the working directory", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "." })).toBe(process.cwd());
  });

  test("resolves PASEO_HOME without creating it", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "paseo-home-parent-"));
    const paseoHome = path.join(parent, "home");
    try {
      expect(resolvePaseoHome({ PASEO_HOME: paseoHome })).toBe(paseoHome);
      expect(existsSync(paseoHome)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
