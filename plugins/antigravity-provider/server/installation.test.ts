import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ProviderInstallationLaunch,
  ProviderUpdateReport,
} from "@getpaseo/plugin/server/provider";
import { readAgyVersion } from "./agy-cli.js";
import { antigravityManifestTarget, createAntigravityInstallation } from "./installation.js";

const temporary: string[] = [];
const signal = new AbortController().signal;

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createFakeAgyBinary(body: string | ((dir: string) => string), name = "agy") {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-install-"));
  temporary.push(dir);
  const binDir = path.join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  const source = typeof body === "function" ? body(dir) : body;
  let command: string;
  if (process.platform === "win32") {
    const script = path.join(binDir, `${name}.cjs`);
    command = path.join(binDir, `${name}.cmd`);
    await writeFile(script, `${source}\n`);
    await writeFile(command, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    command = path.join(binDir, name);
    await writeFile(command, `#!/usr/bin/env node\n${source}\n`);
    await chmod(command, 0o755);
  }
  const launch: ProviderInstallationLaunch = {
    command,
    args: ["acp"],
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
    resolved: true,
  };
  return { dir, binDir, command, launch };
}

function manifestFetch(
  body: unknown,
  options: { status?: number; onRequest?: (url: string) => void } = {},
): typeof fetch {
  return async (input) => {
    const url = String(input);
    options.onRequest?.(url);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status: options.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("antigravityManifestTarget", () => {
  it("maps supported Node platforms and architectures to Antigravity manifest targets", () => {
    expect(antigravityManifestTarget("linux", "x64")).toBe("linux_amd64");
    expect(antigravityManifestTarget("linux", "arm64")).toBe("linux_arm64");
    expect(antigravityManifestTarget("darwin", "x64")).toBe("darwin_amd64");
    expect(antigravityManifestTarget("darwin", "arm64")).toBe("darwin_arm64");
    expect(antigravityManifestTarget("win32", "x64")).toBe("windows_amd64");
    expect(antigravityManifestTarget("win32", "arm64")).toBe("windows_arm64");
  });

  it("returns null for unsupported platforms or architectures", () => {
    expect(antigravityManifestTarget("freebsd", "x64")).toBeNull();
    expect(antigravityManifestTarget("linux", "ia32")).toBeNull();
    expect(antigravityManifestTarget("win32", "arm")).toBeNull();
  });
});

describe("createAntigravityInstallation checkForUpdates", () => {
  it("requests the target manifest URL and reports available, current, or newer installed", async () => {
    const requested: string[] = [];
    const launch: ProviderInstallationLaunch = {
      command: "/tmp/agy",
      args: ["acp"],
      env: {},
      resolved: true,
    };
    const installation = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: manifestFetch(
        {
          version: "1.6.4",
          url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4/linux-x64/cli_linux_x64.tar.gz",
        },
        { onRequest: (url) => requested.push(url) },
      ),
    });

    await expect(
      installation.checkForUpdates!({ launch, installedVersion: "1.6.3", signal }),
    ).resolves.toEqual({ status: "available", versions: ["1.6.4"] });
    expect(requested).toEqual([
      "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json",
    ]);

    await expect(
      installation.checkForUpdates!({ launch, installedVersion: "1.6.4", signal }),
    ).resolves.toEqual({ status: "current" });

    await expect(
      installation.checkForUpdates!({ launch, installedVersion: "1.7.0", signal }),
    ).resolves.toEqual({ status: "current" });
  });

  it("reads the installed version via readAgyVersion when installedVersion is omitted", async () => {
    const { launch } = await createFakeAgyBinary(`
      if (process.argv[2] === "--version") console.log("1.6.3");
    `);
    const installation = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: manifestFetch({ version: "1.6.4" }),
    });
    await expect(installation.checkForUpdates!({ launch, signal })).resolves.toEqual({
      status: "available",
      versions: ["1.6.4"],
    });
  });

  it("degrades to unknown on unsupported platform/arch without calling fetch", async () => {
    let called = false;
    const installation = createAntigravityInstallation({
      platform: "freebsd",
      arch: "x64",
      fetchImpl: async () => {
        called = true;
        throw new Error("should not be called");
      },
    });
    const result = await installation.checkForUpdates!({
      installedVersion: "1.6.3",
      signal,
    });
    expect(result.status).toBe("unknown");
    expect(called).toBe(false);
  });

  it("degrades to unknown on offline errors, non-2xx responses, invalid JSON, and unreadable versions", async () => {
    const launch: ProviderInstallationLaunch = {
      command: "/tmp/agy",
      args: ["acp"],
      env: {},
      resolved: true,
    };

    const offline = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(
      (await offline.checkForUpdates!({ launch, installedVersion: "1.6.3", signal })).status,
    ).toBe("unknown");

    const http503 = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: manifestFetch("unavailable", { status: 503 }),
    });
    expect(
      (await http503.checkForUpdates!({ launch, installedVersion: "1.6.3", signal })).status,
    ).toBe("unknown");

    const badJson = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: manifestFetch("<html>oops</html>"),
    });
    expect(
      (await badJson.checkForUpdates!({ launch, installedVersion: "1.6.3", signal })).status,
    ).toBe("unknown");

    const missingVersion = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: manifestFetch({ url: "https://example.com/agy.tar.gz" }),
    });
    expect(
      (await missingVersion.checkForUpdates!({ launch, installedVersion: "1.6.3", signal })).status,
    ).toBe("unknown");

    const badRelease = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: manifestFetch({ version: "nightly" }),
    });
    expect(
      (await badRelease.checkForUpdates!({ launch, installedVersion: "1.6.3", signal })).status,
    ).toBe("unknown");

    const unreadableInstalled = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: manifestFetch({ version: "1.6.4" }),
    });
    expect(
      (
        await unreadableInstalled.checkForUpdates!({
          launch,
          installedVersion: "agy dev build",
          signal,
        })
      ).status,
    ).toBe("unknown");
  });

  it("degrades to unknown when the manifest request times out", async () => {
    const installation = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      checkTimeoutMs: 25,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        }),
    });
    const result = await installation.checkForUpdates!({
      installedVersion: "1.6.3",
      signal,
    });
    expect(result).toEqual({
      status: "unknown",
      message: "Antigravity update check timed out.",
    });
  });

  it("rethrows when the caller cancels checkForUpdates", async () => {
    const controller = new AbortController();
    const installation = createAntigravityInstallation({
      platform: "linux",
      arch: "x64",
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          controller.abort(new Error("cancelled by caller"));
        }),
    });
    await expect(
      installation.checkForUpdates!({ installedVersion: "1.6.3", signal: controller.signal }),
    ).rejects.toThrow("cancelled by caller");
  });
});

describe("createAntigravityInstallation update", () => {
  it("fails cleanly when agy is not installed", async () => {
    const reports: ProviderUpdateReport[] = [];
    const installation = createAntigravityInstallation();
    await expect(
      installation.update!({
        launch: { command: "agy", args: ["acp"], env: {}, resolved: false },
        signal,
        report: (event) => reports.push(event),
      }),
    ).resolves.toEqual({
      status: "failed",
      message: "Antigravity CLI is not installed.",
    });
    expect(reports).toEqual([]);
  });

  it("rejects custom wrappers and extra flags before acp without executing them", async () => {
    const markerDir = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-marker-"));
    temporary.push(markerDir);
    const marker = path.join(markerDir, "ran");
    const recordMarker = `
      const { writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" "));
    `;
    const { launch } = await createFakeAgyBinary(recordMarker, "agy-wrapper");
    const direct = await createFakeAgyBinary(recordMarker);
    const installation = createAntigravityInstallation();
    const cases: ProviderInstallationLaunch[] = [
      launch,
      { ...direct.launch, command: process.execPath, args: [direct.command, "acp"] },
      { ...direct.launch, args: ["--profile", "work", "acp"] },
      { ...direct.launch, args: ["--debug"] },
    ];

    for (const candidate of cases) {
      const reports: ProviderUpdateReport[] = [];
      const result = await installation.update!({
        launch: candidate,
        signal,
        report: (event) => reports.push(event),
      });
      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.message).toMatch(/direct agy command/i);
      }
      expect(reports).toEqual([]);
    }
    await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("streams Running status, stdout, and stderr, and invalidates the cached version on success", async () => {
    const { command, launch } = await createFakeAgyBinary(
      (dir) => `
      const { existsSync, writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const versionFile = join(${JSON.stringify(dir)}, "version");
      const args = process.argv.slice(2);
      if (args[0] === "--version") {
        const version = existsSync(versionFile) ? "1.6.4" : "1.6.3";
        console.log(version);
        process.exit(0);
      }
      if (args[0] === "update" && args.length === 1) {
        process.stdout.write("Checking for updates...\\n");
        process.stderr.write("Downloading 1.6.4...\\n");
        writeFileSync(versionFile, "1.6.4");
        process.stdout.write("Updated to 1.6.4\\n");
        process.exit(0);
      }
      process.exit(2);
    `,
    );

    const installation = createAntigravityInstallation();
    expect(await readAgyVersion(launch)).toBe("1.6.3");

    const reports: ProviderUpdateReport[] = [];
    const result = await installation.update!({
      launch: { ...launch, args: ["acp", "--extra-acp-flag"] },
      signal,
      report: (event) => reports.push(event),
    });

    expect(result).toEqual({
      status: "succeeded",
      message:
        "Antigravity is updated. New agents use the new version; running agents keep theirs until restarted.",
    });
    expect(reports[0]).toEqual({ type: "message", text: `Running ${command} update\n` });
    expect(
      reports
        .filter((event) => event.type === "stdout")
        .map((event) => event.text)
        .join(""),
    ).toBe("Checking for updates...\nUpdated to 1.6.4\n");
    expect(
      reports
        .filter((event) => event.type === "stderr")
        .map((event) => event.text)
        .join(""),
    ).toBe("Downloading 1.6.4...\n");

    // Re-inspecting immediately must return 1.6.4 even though the binary file mtime/size did not change.
    expect(await readAgyVersion(launch)).toBe("1.6.4");
  });

  it("reports non-zero exit codes cleanly", async () => {
    const { command, launch } = await createFakeAgyBinary(`
      process.stderr.write("network offline\\n");
      process.exit(7);
    `);
    const installation = createAntigravityInstallation();
    const reports: ProviderUpdateReport[] = [];
    const result = await installation.update!({
      launch,
      signal,
      report: (event) => reports.push(event),
    });

    expect(result).toEqual({
      status: "failed",
      message: `${command} update exited with code 7`,
    });
    expect(reports).toEqual([
      { type: "message", text: `Running ${command} update\n` },
      { type: "stderr", text: "network offline\n" },
    ]);
  });
});
