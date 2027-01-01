import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePaseoCliBinDir, resolvePaseoCliExecutablePath } from "./paseo-cli-path.js";

const originalPaseoCli = process.env.PASEO_CLI;

afterEach(() => {
  if (originalPaseoCli === undefined) {
    delete process.env.PASEO_CLI;
  } else {
    process.env.PASEO_CLI = originalPaseoCli;
  }
});

describe("paseo-cli-path", () => {
  it("resolves executable and bin dir from PASEO_CLI", () => {
    const cliPath = path.join(path.sep, "opt", "paseo", "bin", "paseo");
    process.env.PASEO_CLI = `  ${cliPath}  `;

    expect(resolvePaseoCliExecutablePath()).toBe(path.resolve(cliPath));
    expect(resolvePaseoCliBinDir()).toBe(path.dirname(path.resolve(cliPath)));
  });

  it("returns null when PASEO_CLI is unset or blank without resolving @getpaseo/cli", () => {
    delete process.env.PASEO_CLI;
    expect(resolvePaseoCliExecutablePath()).toBeNull();
    expect(resolvePaseoCliBinDir()).toBeNull();

    process.env.PASEO_CLI = "   ";
    expect(resolvePaseoCliExecutablePath()).toBeNull();
    expect(resolvePaseoCliBinDir()).toBeNull();
  });
});
