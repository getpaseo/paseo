import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, lstat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import contribute from "./index.server.js";

let root: string;
let target: string;
let busy = false;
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
      agents: { list: async () => ({ entries: [] }) },
      terminals: { list: async () => ({ entries: [] }) },
    },
  });
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "worktree-storage-"));
  target = join(root, "node_modules");
  busy = false;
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
