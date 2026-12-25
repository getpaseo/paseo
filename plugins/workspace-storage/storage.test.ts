import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, lstat, symlink, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import contribute from "./index.server.js";

// Other users' processes can expose cwd while denying fd enumeration. Exercise
// real cwd and open-file checks using the process that owns this disposable fixture.
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readdir: (...args: Parameters<typeof fs.readdir>) =>
      args[0] === "/proc" ? Promise.resolve([String(process.pid)]) : fs.readdir(...args),
  };
});

let root: string;
let target: string;
let busy = false;
let terminalCwd: string | null = null;
const handle = vi.fn();
contribute({ handle } as never);
async function call(name: string, input: unknown) {
  const [, handler] = handle.mock.calls.find(([rpc]) => rpc.name === name)!;
  return handler(input, {
    paseo: {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "w",
              workspaceDirectory: root,
              worktreeSlug: "tree",
              scripts: [],
              status: busy ? "running" : "done",
            },
          ],
          pageInfo: {},
        }),
      },
      agents: { list: async () => ({ entries: [], pageInfo: {} }) },
      terminals: { list: async () => ({ entries: terminalCwd ? [{ cwd: terminalCwd }] : [] }) },
    },
  });
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "worktree-storage-"));
  target = join(root, "node_modules");
  busy = false;
  terminalCwd = null;
  execFileSync("git", ["init", "-q", root]);
  await mkdir(target);
  await writeFile(join(target, "dependency"), "fixture");
  for (const name of ["package.json", "package-lock.json"]) await writeFile(join(root, name), "{}");
  await writeFile(join(root, ".gitignore"), "node_modules/\n");
  execFileSync("git", ["-C", root, "add", "."]);
  await call("storage.list", {});
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
it.skipIf(process.platform !== "linux")(
  "rechecks activity and removes only the selected dependencies",
  async () => {
    const { identity } = await call("storage.measure", { id: "w" });
    expect(identity).toBeTruthy();
    busy = true;
    await expect(call("storage.reclaim", { id: "w", identity })).rejects.toThrow(/active/);
    busy = false;
    await expect(call("storage.reclaim", { id: "w", identity })).resolves.toEqual({
      removed: true,
    });
    expect(await lstat(join(root, "package-lock.json"))).toBeTruthy();
  },
);
it.skipIf(process.platform !== "linux")(
  "retains nested repositories, symlinks, and tracked dependencies",
  async () => {
    execFileSync("git", ["init", "-q", join(target, "nested")]);
    const { identity } = await call("storage.measure", { id: "w" });
    await expect(call("storage.reclaim", { id: "w", identity })).rejects.toThrow(/nested/);
    execFileSync("git", ["-C", root, "add", "-f", "node_modules/dependency"]);
    expect((await call("storage.measure", { id: "w" })).identity).toBeNull();
    await rm(target, { recursive: true });
    await symlink(root, target);
    expect((await call("storage.measure", { id: "w" })).identity).toBeNull();
  },
);

it.skipIf(process.platform !== "linux")(
  "retains dependencies when a terminal is open below the root",
  async () => {
    const { identity } = await call("storage.measure", { id: "w" });
    terminalCwd = join(root, "packages", "web");
    await expect(call("storage.reclaim", { id: "w", identity })).rejects.toThrow(/terminal/);
    expect(await lstat(target)).toBeTruthy();
  },
);

it.skipIf(process.platform !== "linux")(
  "refuses a replacement dependency directory after preview",
  async () => {
    const { identity } = await call("storage.measure", { id: "w" });
    await rm(target, { recursive: true });
    await mkdir(target);
    await expect(call("storage.reclaim", { id: "w", identity })).rejects.toThrow(/changed/);
    expect(await lstat(target)).toBeTruthy();
  },
);
it("includes a worktree without reinstallable dependencies in the inventory", async () => {
  await rm(join(root, "package-lock.json"));
  const usage = await call("storage.measure", { id: "w" });
  expect(usage.identity).toBeNull();
  expect(usage.bytes).toBeGreaterThan(0);
});

it.skipIf(process.platform !== "linux")(
  "retains dependencies held open by a process outside the worktree",
  async () => {
    const { identity } = await call("storage.measure", { id: "w" });
    const file = await open(join(target, "dependency"));
    try {
      await expect(call("storage.reclaim", { id: "w", identity })).rejects.toThrow(/process/);
    } finally {
      await file.close();
    }
    expect(await lstat(target)).toBeTruthy();
  },
);
