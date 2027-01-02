import { listCommands, readCommandInput, runCommand } from "./commands.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readPersistedConfig } from "@getpaseo/server/configuration";

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

const descriptor = {
  id: "builds.v1",
  description: "Build count",
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
};
const invokePluginRpc = vi.fn(
  async (_pluginId: string, method: string, _input: unknown): Promise<unknown> =>
    method === "reads.describe.v1"
      ? { reads: [descriptor] }
      : { id: descriptor.id, data: { count: 1 } },
);
const listPlugins = vi.fn(async () => [
  {
    id: "git-plugin",
    path: "/plugins/git-plugin",
    enabled: true,
    status: "running" as const,
    source: "git" as const,
    commit: "1557a34c91e2abcdef",
    ref: "main",
    installation: {
      identity: {
        kind: "git" as const,
        remote: "https://example.test/plugin.git",
        pluginPath: ".",
      },
      currentRevision: "1557a34c91e2abcdef",
    },
  },
  {
    id: "legacy-plugin",
    path: "/plugins/legacy-plugin",
    enabled: true,
    status: "failed" as const,
    error: "This plugin was made for an older version of Paseo",
  },
]);
const getPluginLogs = vi.fn(async () => [
  {
    sequence: 1,
    timestamp: "2026-08-16T12:00:00.000Z",
    stream: "stdout" as const,
    message: "ready",
  },
]);
const installPluginSource = vi.fn(async () => ({
  id: "trusted-plugin",
  path: "/plugins/trusted-plugin",
  enabled: true,
  status: "running" as const,
}));
const installDirectoryPlugin = vi.fn(async () => ({
  id: "legacy-plugin",
  path: "/plugins/legacy-plugin",
  enabled: true,
  status: "running" as const,
}));
const previewPluginUpdates = vi.fn(async () => []);
const setPluginRequired = vi.fn(async (id: string, required: boolean) => ({
  id,
  path: `/plugins/${id}`,
  enabled: true,
  required,
  status: "running" as const,
}));
const close = vi.fn(async () => undefined);
const features: {
  pluginManagement?: boolean;
  pluginRequired?: boolean;
  pluginLogs?: boolean;
  pluginGitManagement?: boolean;
  pluginSourceInstallation?: boolean;
  pluginSourceUpdates?: boolean;
} = {};

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({
    getLastServerInfoMessage: () => ({ features, serverId: "srv" }),
    invokePluginRpc,
    listPlugins,
    getPluginLogs,
    installDirectoryPlugin,
    installPluginSource,
    previewPluginUpdates,
    setPluginRequired,
    close,
  })),
}));

import { render } from "../../output/render.js";
import {
  createPluginCommand,
  runPluginInstallCommand,
  runPluginUpdateCommand,
  runPluginListCommand,
  runPluginLogsCommand,
  runPluginSetRequiredCommand,
} from "./index.js";

describe("plugin management commands", () => {
  beforeEach(() => {
    features.pluginManagement = false;
    features.pluginRequired = false;
    features.pluginLogs = false;
    features.pluginGitManagement = false;
    features.pluginSourceInstallation = false;
    features.pluginSourceUpdates = false;
    vi.clearAllMocks();
  });

  it("discovers only the selected plugin and keeps command IDs out of the RPC method", async () => {
    features.pluginManagement = true;
    const catalog = await listCommands("build", { daemonTarget });
    expect(catalog.data).toEqual({
      serverId: "srv",
      pluginId: "build",
      commands: [{ ...descriptor, effect: "read" }],
    });
    expect(render(catalog)).toContain("builds.v1");
    const result = await runCommand("build", descriptor.id, { daemonTarget, serverId: "srv" });
    expect(JSON.parse(render(result, { format: "json" }))).toEqual({
      serverId: "srv",
      pluginId: "build",
      id: descriptor.id,
      data: { count: 1 },
    });
    expect(invokePluginRpc.mock.calls).toEqual([
      ["build", "reads.describe.v1", {}],
      ["build", "reads.describe.v1", {}],
      ["build", "reads.query.v1", { id: descriptor.id, input: {} }],
    ]);
    expect(listPlugins).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("rejects a different host before discovery and undeclared IDs before dispatch", async () => {
    features.pluginManagement = true;
    await expect(
      runCommand("build", descriptor.id, { daemonTarget, serverId: "other" }),
    ).rejects.toThrow("Host changed");
    expect(invokePluginRpc).not.toHaveBeenCalled();
    await expect(
      runCommand("build", "delete.v1", { daemonTarget, serverId: "srv" }),
    ).rejects.toThrow("unavailable");
    expect(invokePluginRpc).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("rejects duplicate, unversioned, incomplete and oversized catalogs", async () => {
    features.pluginManagement = true;
    for (const reads of [
      [descriptor, descriptor],
      [{ ...descriptor, id: "unversioned" }],
      [{ ...descriptor, inputSchema: {} }],
      Array(33).fill(descriptor),
    ]) {
      invokePluginRpc.mockResolvedValueOnce({ reads });
      await expect(listCommands("build", { daemonTarget })).rejects.toThrow(
        "Invalid plugin command",
      );
    }
  });

  it("refuses non-read effects and rechecks registration before dispatch", async () => {
    features.pluginManagement = true;
    invokePluginRpc.mockResolvedValueOnce({ reads: [{ ...descriptor, effect: "read" }] });
    const catalog = await listCommands("build", { daemonTarget });
    expect(render(catalog)).toContain("[read]");
    for (const effect of ["write", "unknown", null]) {
      invokePluginRpc.mockResolvedValueOnce({ reads: [{ ...descriptor, effect }] });
      await expect(
        runCommand("build", descriptor.id, { daemonTarget, serverId: "srv" }),
      ).rejects.toThrow("Invalid plugin command");
    }
    expect(invokePluginRpc.mock.calls.every(([, method]) => method === "reads.describe.v1")).toBe(
      true,
    );
  });

  it("rejects substituted or oversized responses and hides plugin error text", async () => {
    features.pluginManagement = true;
    const read = () => runCommand("build", descriptor.id, { daemonTarget, serverId: "srv" });
    for (const result of [
      { id: "other.v1", data: {} },
      { id: descriptor.id, data: { huge: "a".repeat(524288) } },
    ]) {
      invokePluginRpc.mockResolvedValueOnce({ reads: [descriptor] }).mockResolvedValueOnce(result);
      await expect(read()).rejects.toThrow("Invalid plugin command response");
    }
    invokePluginRpc
      .mockResolvedValueOnce({ reads: [descriptor] })
      .mockRejectedValueOnce(new Error("private"));
    await expect(read()).rejects.toThrow(/^Plugin command failed\. Check your access and input\.$/);
  });

  it("accepts chunked input and rejects malformed or oversized stdin", async () => {
    async function* source(...chunks: string[]) {
      for (const chunk of chunks) yield Buffer.from(chunk);
    }
    await expect(readCommandInput(source('{"limit":', "3}"))).resolves.toEqual({ limit: 3 });
    await expect(readCommandInput(source("{"))).rejects.toThrow("Expected JSON");
    await expect(readCommandInput(source("é".repeat(8193)))).rejects.toThrow("16 KiB");
  });

  it("requires host support before attempting a management RPC", async () => {
    await expect(
      runPluginListCommand(undefined, { daemonTarget }, {} as never),
    ).rejects.toMatchObject({
      code: "DAEMON_UPDATE_REQUIRED",
      message: "Update the host to use plugin management.",
    });
    expect(listPlugins).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("keeps status as a hidden alias for the network-free plugin list", async () => {
    features.pluginManagement = true;
    const command = createPluginCommand();

    await command.parseAsync(["status"], { from: "user" });

    expect(listPlugins).toHaveBeenCalledTimes(1);
    expect(command.helpInformation()).not.toContain("status");
  });

  it("lists runtime state and the installed commit without an upstream commit", async () => {
    features.pluginManagement = true;

    const result = await runPluginListCommand(undefined, { daemonTarget }, {} as never);
    const output = render(result, { noColor: true });

    expect(output).toContain("SOURCE");
    expect(output).toContain("REQUIRED");
    expect(output).toContain("REVISION");
    expect(output).not.toContain("LATEST");
    expect(output).toContain("1557a34c91e2");
    expect(output).toContain("This plugin was made for an older version of Paseo");
  });

  it("filters the shared ls and status command by plugin ID", async () => {
    features.pluginManagement = true;

    const result = await runPluginListCommand("legacy-plugin", { daemonTarget }, {} as never);

    expect(result.data.map((plugin) => plugin.id)).toEqual(["legacy-plugin"]);
  });

  it("requires plugin log support before attempting the RPC", async () => {
    await expect(
      runPluginLogsCommand("example", { daemonTarget }, {} as never),
    ).rejects.toMatchObject({
      code: "DAEMON_UPDATE_REQUIRED",
      message: "Update the host to view plugin logs.",
    });
    expect(getPluginLogs).not.toHaveBeenCalled();
  });

  it("returns readable and JSON plugin log output", async () => {
    features.pluginLogs = true;
    const result = await runPluginLogsCommand("example", { daemonTarget }, {} as never);

    expect(getPluginLogs).toHaveBeenCalledWith("example");
    expect(render(result, { noColor: true })).toContain("ready");
    expect(JSON.parse(render(result, { format: "json" }))).toEqual([
      {
        sequence: 1,
        timestamp: "2026-08-16T12:00:00.000Z",
        stream: "stdout",
        message: "ready",
      },
    ]);
  });

  it("makes trust explicit at the plugin add entry point", () => {
    const command = createPluginCommand();
    expect(
      command.commands.find((subcommand) => subcommand.name() === "install")?.description(),
    ).toContain("Trust and install");
    expect(command.helpInformation()).toContain("trusted, unsandboxed plugins");
  });

  it("prints the trust acknowledgement before installing", async () => {
    features.pluginSourceInstallation = true;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const command = createPluginCommand();

    await command.parseAsync(["install", "/plugins/trusted-plugin"], { from: "user" });

    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("preparation commands run unsandboxed on the daemon host"),
    );
    expect(installPluginSource).toHaveBeenCalledWith({ source: "/plugins/trusted-plugin" });
    stderr.mockRestore();
  });

  it("requires source support for directory installs without using the legacy RPC", async () => {
    features.pluginManagement = true;
    features.pluginGitManagement = true;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await expect(
      runPluginInstallCommand("/plugins/trusted-plugin", { daemonTarget }, {} as never),
    ).rejects.toMatchObject({
      code: "DAEMON_UPDATE_REQUIRED",
      message: "Update the host to install plugin sources.",
    });
    expect(installPluginSource).not.toHaveBeenCalled();
    expect(installDirectoryPlugin).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  it.each([undefined, false, true])(
    "installs with source support and Git support=%s",
    async (gitSupport) => {
      features.pluginSourceInstallation = true;
      features.pluginGitManagement = gitSupport;
      await runPluginInstallCommand("npm:@acme/review@^1.0.0", { daemonTarget }, {} as never);
      expect(installPluginSource).toHaveBeenCalledWith({ source: "npm:@acme/review@^1.0.0" });
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it.each([undefined, false])(
    "rejects installs before an RPC when source support=%s despite Git support",
    async (sourceSupport) => {
      features.pluginGitManagement = true;
      features.pluginSourceInstallation = sourceSupport;
      await expect(
        runPluginInstallCommand("owner/review", { daemonTarget }, {} as never),
      ).rejects.toMatchObject({
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to install plugin sources.",
      });
      expect(installPluginSource).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it.each([undefined, false])(
    "rejects --require before installing when required plugin support=%s",
    async (requiredSupport) => {
      features.pluginSourceInstallation = true;
      features.pluginRequired = requiredSupport;

      await expect(
        runPluginInstallCommand("owner/review", { daemonTarget, require: true }, {} as never),
      ).rejects.toMatchObject({
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to configure required plugins.",
      });
      expect(installPluginSource).not.toHaveBeenCalled();
      expect(setPluginRequired).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it.each([undefined, false, true])(
    "reviews updates with source install support=%s",
    async (sourceSupport) => {
      features.pluginSourceUpdates = true;
      features.pluginSourceInstallation = sourceSupport;
      await runPluginUpdateCommand("review", { daemonTarget }, {} as never);
      expect(previewPluginUpdates).toHaveBeenCalledWith({ pluginId: "review", target: undefined });
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it.each([undefined, false])(
    "rejects reviewed updates when support=%s despite legacy Git support",
    async (gitSupport) => {
      features.pluginSourceInstallation = true;
      features.pluginGitManagement = true;
      features.pluginSourceUpdates = gitSupport;
      await expect(
        runPluginUpdateCommand("review", { daemonTarget }, {} as never),
      ).rejects.toMatchObject({
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to review plugin updates.",
      });
      expect(previewPluginUpdates).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it("folds the legacy --path option into the plugin source reference", async () => {
    features.pluginSourceInstallation = true;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const command = createPluginCommand();

    await command.parseAsync(["install", "git:owner/monorepo", "--path", "plugins/review"], {
      from: "user",
    });

    expect(installPluginSource).toHaveBeenCalledWith({
      source: "git:owner/monorepo:plugins/review",
    });
    stderr.mockRestore();
  });

  it("keeps an absolute monorepo path as one plugin source reference", async () => {
    features.pluginSourceInstallation = true;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const command = createPluginCommand();

    await command.parseAsync(["install", "/plugins/monorepo:plugins/review"], { from: "user" });

    expect(installPluginSource).toHaveBeenCalledWith({
      source: "/plugins/monorepo:plugins/review",
    });
    stderr.mockRestore();
  });
});

import { reviewPluginUpdates, type UpdateInteraction } from "./update.js";
import type {
  PluginUpdatePreview,
  PluginUpdateProposal,
  PluginUpdateResult,
} from "@getpaseo/protocol/messages";
function reviewFixture(answer = true, outcome: "update" | "installed-newer" = "update") {
  const proposal: PluginUpdateProposal = {
    id: "review",
    expected: {
      identity: { kind: "npm", packageName: "review", pluginPath: "." },
      installationRoot: "/owned/one",
      revision: "1.0.0",
    },
    target: {
      kind: "npm",
      version: "1.1.0",
      resolved: "https://registry.npmjs.org/review.tgz",
      integrity: "sha512-test",
    },
  };
  const preview: PluginUpdatePreview = {
    id: "review",
    outcome,
    links: ["https://npmjs.com/package/review/v/1.1.0"],
    current: { identity: proposal.expected.identity, currentRevision: "1.0.0" },
    target: proposal.target,
    ...(outcome === "update" ? { proposal } : {}),
  };
  const applied: PluginUpdateProposal[][] = [];
  const questions: string[] = [];
  const output: string[] = [];
  const client = {
    previewPluginUpdates: async () => [preview],
    applyPluginUpdates: async (
      proposals: PluginUpdateProposal[],
    ): Promise<PluginUpdateResult[]> => {
      applied.push(proposals);
      return [{ id: "review", outcome: "updated" }];
    },
  };
  const interaction: UpdateInteraction = {
    interactive: true,
    structured: false,
    write: (text) => {
      output.push(text);
    },
    confirm: async (question) => {
      questions.push(question);
      return answer;
    },
  };
  return { client, interaction, proposal, applied, questions, output };
}
describe("reviewed plugin update workflow", () => {
  it("prints target and links, then declines without applying", async () => {
    const f = reviewFixture(false);
    expect(await reviewPluginUpdates(f.client, { pluginId: "review" }, f.interaction)).toEqual([
      { id: "review", outcome: "declined" },
    ]);
    expect(f.output.join("")).toContain("1.0.0 → 1.1.0");
    expect(f.output.join("")).toContain("Review: https://");
    expect(f.questions).toEqual(["Update review? [y/N] "]);
    expect(f.applied).toEqual([]);
  });
  it("applies exactly the displayed proposal after approval", async () => {
    const f = reviewFixture();
    await reviewPluginUpdates(f.client, { pluginId: "review" }, f.interaction);
    expect(f.applied).toEqual([[f.proposal]]);
  });
  it.each([{ yes: true }, { version: "stable" }, { ref: "v1" }])(
    "skips questions for %j",
    async (options) => {
      const f = reviewFixture();
      await reviewPluginUpdates(f.client, { pluginId: "review", ...options }, f.interaction);
      expect(f.questions).toEqual([]);
      expect(f.applied).toEqual([[f.proposal]]);
    },
  );
  it("check takes precedence over yes and explicit targets", async () => {
    const f = reviewFixture();
    await reviewPluginUpdates(
      f.client,
      { pluginId: "review", check: true, yes: true, version: "1.1.0" },
      f.interaction,
    );
    expect(f.applied).toEqual([]);
    expect(f.questions).toEqual([]);
  });
  it("yes never applies an ordinary downgrade", async () => {
    const f = reviewFixture(true, "installed-newer");
    await reviewPluginUpdates(f.client, { all: true, yes: true }, f.interaction);
    expect(f.applied).toEqual([]);
    expect(f.questions).toEqual([]);
  });
  it.each([{ interactive: false }, { structured: true }])(
    "requires explicit approval for %j",
    async (flags) => {
      const f = reviewFixture();
      await expect(
        reviewPluginUpdates(f.client, { pluginId: "review" }, { ...f.interaction, ...flags }),
      ).rejects.toThrow("Confirmation required");
      expect(f.applied).toEqual([]);
    },
  );
});

describe("plugin require and unrequire commands", () => {
  beforeEach(() => {
    features.pluginRequired = false;
    vi.clearAllMocks();
  });

  it("requires host support before toggling required on a running daemon", async () => {
    await expect(
      runPluginSetRequiredCommand("git-plugin", true, { daemonTarget }),
    ).rejects.toMatchObject({
      code: "DAEMON_UPDATE_REQUIRED",
      message: "Update the host to configure required plugins.",
    });
    expect(setPluginRequired).not.toHaveBeenCalled();
  });

  it("calls setPluginRequired on a capable host", async () => {
    features.pluginRequired = true;
    const result = await runPluginSetRequiredCommand("git-plugin", true, { daemonTarget });
    expect(setPluginRequired).toHaveBeenCalledWith("git-plugin", true);
    expect(result.data).toMatchObject({ id: "git-plugin", required: true });
  });

  it("updates config.json offline when the local daemon is stopped", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-offline-"));
    try {
      await writeFile(
        path.join(home, "config.json"),
        JSON.stringify({
          version: 1,
          pluginsEnabled: true,
          plugins: {
            guard: { source: "directory", path: "/plugins/guard", enabled: true },
          },
        }),
      );
      const localTarget = { kind: "instance" as const, home };
      const requiredResult = await runPluginSetRequiredCommand("guard", true, {
        daemonTarget: localTarget,
        offline: true,
      });
      expect(requiredResult.data).toEqual({
        id: "guard",
        path: "/plugins/guard",
        enabled: true,
        required: true,
      });
      expect(render(requiredResult, { noColor: true })).not.toContain("STATUS");
      expect(readPersistedConfig(home).plugins?.guard?.required).toBe(true);

      const unrequiredResult = await runPluginSetRequiredCommand("guard", false, {
        daemonTarget: localTarget,
        offline: true,
      });
      expect(unrequiredResult.data).toEqual({
        id: "guard",
        path: "/plugins/guard",
        enabled: true,
        required: false,
      });
      expect(readPersistedConfig(home).plugins?.guard?.required).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects --offline when a daemon instance is running without a listen address", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-offline-starting-"));
    try {
      await writeFile(
        path.join(home, "config.json"),
        JSON.stringify({
          version: 1,
          pluginsEnabled: true,
          plugins: {
            guard: { source: "directory", path: "/plugins/guard", enabled: true },
          },
        }),
      );
      await writeFile(
        path.join(home, "paseo.pid"),
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date().toISOString(),
          hostname: "localhost",
          uid: 0,
          listen: null,
        }),
      );
      await expect(
        runPluginSetRequiredCommand("guard", true, {
          daemonTarget: { kind: "instance", home },
          offline: true,
        }),
      ).rejects.toThrow("Daemon is running; omit --offline to update the running daemon.");
      expect(readPersistedConfig(home).plugins?.guard?.required).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects --offline when targeting a remote host", async () => {
    await expect(
      runPluginSetRequiredCommand("guard", false, { daemonTarget, offline: true }),
    ).rejects.toThrow("Offline plugin configuration requires a local daemon (--home), not --host");
  });
});
