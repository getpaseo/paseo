import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";
import { detectPiDistribution, piUpdateCommand, piVersionLabel } from "./distribution.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTempDir(root)));
});

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

async function executable(relativePath: string, content: Buffer | string): Promise<string> {
  const root = await createTempDir("paseo-pi-dist-");
  roots.push(root);
  const file = path.join(root, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, { mode: 0o755 });
  return file;
}

const nativePiRust = Buffer.concat([ELF, Buffer.alloc(2 << 20), Buffer.from("PI_RUST_VERSION")]);

describe("Pi distribution detection", () => {
  test("tells the three harnesses apart", async () => {
    const script = await executable("pi", "#!/usr/bin/env node\n");
    const nativeUpstream = await executable("pi", Buffer.concat([ELF, Buffer.alloc(64)]));
    const rust = await executable("pi", nativePiRust);
    const kind = async (command: string, versionOutput: string) =>
      (await detectPiDistribution({ command, versionOutput })).kind;
    await expect(kind(script, "1.10.0")).resolves.toBe("pi");
    await expect(kind(nativeUpstream, "1.10.0")).resolves.toBe("pi");
    await expect(kind(rust, "0.12.76")).resolves.toBe("pi-rust");
    await expect(kind(nativeUpstream, "Pi-Bolt 1.6.0, Pi 1.10.0")).resolves.toBe("pi-bolt");
  });

  test("updates a Homebrew keg with brew, through its symlink", async () => {
    const keg = await executable("Cellar/pi/1.0.0/bin/pi", nativePiRust);
    const prefix = keg.slice(0, keg.indexOf("/Cellar/"));
    const link = path.join(prefix, "pi");
    await fs.symlink(keg, link);
    const distribution = await detectPiDistribution({ command: link, versionOutput: "1.0.0" });
    expect(piUpdateCommand(distribution, { command: link, args: [] })).toEqual({
      command: path.join(prefix, "bin", "brew"),
      args: ["upgrade", "yannelli/tap/pi"],
    });
  });

  test("runs the harness's own updater outside Homebrew", async () => {
    const command = await executable("Cellar/node/22.0.0/bin/pi", "#!/usr/bin/env node\n");
    const distribution = await detectPiDistribution({ command, versionOutput: "1.10.0" });
    expect(piUpdateCommand(distribution, { command, args: ["--x"] })).toEqual({
      command,
      args: ["--x", "update", "--self"],
    });
  });

  test("updates a package manager's Pi-Bolt with that manager", async () => {
    const commandFor = async (installPath: string) => {
      const command = await executable(installPath, "#!/bin/sh\n");
      const versionOutput = "Pi-Bolt 1.6.0, Pi 1.10.0";
      const distribution = await detectPiDistribution({ command, versionOutput });
      const update = piUpdateCommand(distribution, { command, args: [] });
      return [path.basename(update.command), ...update.args].join(" ");
    };
    await expect(commandFor("lib/node_modules/pi-bolt/bin/pi-bolt.exe")).resolves.toBe(
      "npm install -g --allow-scripts=pi-bolt pi-bolt@latest",
    );
    await expect(
      commandFor(".bun/install/global/node_modules/pi-bolt/bin/pi-bolt.exe"),
    ).resolves.toBe("bun add -g --trust pi-bolt@latest");
    await expect(commandFor("scoop/apps/pi-bolt/current/pi-bolt")).resolves.toBe(
      "scoop update pi-bolt",
    );
    await expect(commandFor("mise/installs/pi-bolt/1.0.0/pi-bolt")).resolves.toBe(
      "mise upgrade --bump pi-bolt",
    );
    await expect(commandFor(".pi-bolt/bin/pi-bolt")).resolves.toBe("pi-bolt update --self");
  });

  test("marks pi-rust in the version, which would otherwise read as upstream's", () => {
    expect(piVersionLabel({ kind: "pi-rust", manager: null }, "v0.12.76\n")).toBe(
      "0.12.76 (pi-rust)",
    );
    expect(piVersionLabel({ kind: "pi", manager: null }, "1.10.0")).toBe("1.10.0");
  });
});
