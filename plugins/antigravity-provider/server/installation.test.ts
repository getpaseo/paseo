import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ProviderInstallationLaunch,
  ProviderUpdateReport,
} from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createAntigravityInstallation, readLatestAgyVersion } from "./installation.js";

const directories: string[] = [];
const signal = new AbortController().signal;

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/** An executable called `name` that records its arguments, then runs `script`. */
async function fakeCli(name: string, script: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-install-"));
  directories.push(directory);
  const record = path.join(directory, "args.json");
  const source = path.join(directory, "cli.cjs");
  await writeFile(
    source,
    `require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));
    ${script}`,
  );
  const windows = process.platform === "win32";
  const command = path.join(directory, windows ? `${name}.cmd` : name);
  await writeFile(
    command,
    windows
      ? `@"${process.execPath}" "${source}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${source}" "$@"\n`,
  );
  await chmod(command, 0o755);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const launch: ProviderInstallationLaunch = { command, args: ["acp"], env, resolved: true };
  const args = () =>
    readFile(record, "utf8").then(
      (text) => JSON.parse(text) as string[],
      () => null,
    );
  return { launch, args };
}

async function update(launch: ProviderInstallationLaunch | undefined) {
  const reports: ProviderUpdateReport[] = [];
  const result = await createAntigravityInstallation().update!({
    launch,
    signal,
    report: (event) => reports.push(event),
  });
  const text = (type: ProviderUpdateReport["type"]) =>
    reports
      .filter((event) => event.type === type)
      .map((event) => event.text)
      .join("");
  return { result, text };
}

describe("updating agy", () => {
  it("runs `agy update` and passes its output on", async () => {
    const agy = await fakeCli(
      "agy",
      `console.log("Downloading 1.6.4"); console.error("slow mirror");`,
    );
    const { result, text } = await update(agy.launch);
    expect(result).toEqual({
      status: "succeeded",
      message:
        "Antigravity is updated. New agents use the new version; running agents keep theirs until restarted.",
    });
    expect(await agy.args()).toEqual(["update"]);
    expect(text("stdout").trim()).toBe("Downloading 1.6.4");
    expect(text("stderr").trim()).toBe("slow mirror");
  });

  it("fails when `agy update` fails", async () => {
    const agy = await fakeCli("agy", `console.error("read-only install"); process.exit(3);`);
    const { result, text } = await update(agy.launch);
    expect(result).toEqual({ status: "failed", message: "agy update exited with code 3" });
    expect(text("stderr").trim()).toBe("read-only install");
  });

  it("does not run a custom command with `update`", async () => {
    const wrapper = await fakeCli("my-agy-wrapper", "");
    const { result } = await update(wrapper.launch);
    expect(result).toEqual({
      status: "failed",
      message:
        "Antigravity runs through a custom command, so Paseo cannot update it. Run `agy update` where agy is installed.",
    });
    expect(await wrapper.args()).toBeNull();
  });

  it("fails when agy is not installed", async () => {
    const missing = { command: "agy", args: ["acp"], env: {}, resolved: false };
    const failed = { status: "failed", message: "Antigravity is not installed" };
    expect((await update(missing)).result).toEqual(failed);
    expect((await update(undefined)).result).toEqual(failed);
  });
});

describe("checking for updates", () => {
  const check = (installedVersion: string | undefined, latest: () => Promise<string>) =>
    createAntigravityInstallation({ latestVersion: latest }).checkForUpdates!({
      installedVersion,
      signal,
    });

  it.each([
    ["1.6.3", { status: "available", versions: ["1.6.4"] }],
    ["1.5.30", { status: "available", versions: ["1.6.4"] }],
    ["1.6.4", { status: "current" }],
    ["1.7.0", { status: "current" }],
  ])("compares installed %s with the published 1.6.4", async (installed, expected) => {
    expect(await check(installed, async () => "1.6.4")).toEqual(expected);
  });

  it("cannot tell without a readable version on either side", async () => {
    const published = async () => "1.6.4";
    expect(await check(undefined, published)).toMatchObject({ status: "unknown" });
    expect(await check("nightly", published)).toMatchObject({ status: "unknown" });
    expect(await check("1.6.3", async () => "nightly")).toMatchObject({ status: "unknown" });
  });

  it("cannot tell when the published version cannot be read", async () => {
    const offline = async () => {
      throw new Error("fetch failed");
    };
    expect(await check("1.6.3", offline)).toEqual({
      status: "unknown",
      message: "Could not read the latest Antigravity CLI version: fetch failed",
    });
  });
});

describe("the published version", () => {
  const manifestFor = async (platform: NodeJS.Platform, arch: string) => {
    const urls: string[] = [];
    const version = await readLatestAgyVersion({
      platform,
      arch,
      signal,
      fetch: async (url) => {
        urls.push(String(url));
        return Response.json({ version: "1.6.4", url: "https://example.com", sha512: "0" });
      },
    });
    return { version, manifest: urls[0]?.split("/").pop() };
  };

  it.each([
    ["linux", "x64", "linux_amd64.json"],
    ["linux", "arm64", "linux_arm64.json"],
    ["darwin", "arm64", "darwin_arm64.json"],
    ["darwin", "x64", "darwin_amd64.json"],
    ["win32", "x64", "windows_amd64.json"],
    ["win32", "arm64", "windows_arm64.json"],
  ] as const)("comes from agy's own manifest on %s %s", async (platform, arch, manifest) => {
    expect(await manifestFor(platform, arch)).toEqual({ version: "1.6.4", manifest });
  });

  it.each([
    ["freebsd", "x64"],
    ["linux", "ia32"],
  ] as const)("does not exist on %s %s", async (platform, arch) => {
    await expect(manifestFor(platform, arch)).rejects.toThrow(
      `Antigravity publishes no CLI for ${platform} ${arch}`,
    );
  });

  it.each([
    ["an error page", new Response("nope", { status: 404 })],
    ["text", new Response("<html>")],
    ["JSON without a version", Response.json({ url: "https://example.com" })],
  ])("is rejected when the manifest is %s", async (_, response) => {
    await expect(
      readLatestAgyVersion({
        platform: "linux",
        arch: "x64",
        signal,
        fetch: async () => response,
      }),
    ).rejects.toThrow();
  });
});
