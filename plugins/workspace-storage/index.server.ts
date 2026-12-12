import type { PluginServerContext, PluginHandlerContext } from "@getpaseo/plugin/server";
import type { WorkspaceDescriptorPayload as PaseoWorkspace } from "@getpaseo/protocol/messages";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, join, sep } from "node:path";
import { lstat, readFile, readdir, readlink, realpath } from "node:fs/promises";
import { list, measure, reclaim } from "./shared/contracts.js";

const run = promisify(execFile);
async function groupWorkspaces({ paseo }: PluginHandlerContext) {
  const groups = new Map<string, PaseoWorkspace[]>();
  let cursor: string | undefined;
  do {
    const page = await paseo.workspaces.list({
      includeBackground: true,
      page: { limit: 200, cursor },
    });
    for (const workspace of page.entries) {
      const checkout = workspace.project?.checkout;
      const path = checkout?.worktreeRoot ?? workspace.workspaceDirectory;
      const root = path && (await realpath(path).catch(() => null));
      if (!root) continue;
      const shared = groups.get(root) ?? [];
      shared.push(workspace);
      groups.set(root, shared);
    }
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return groups;
}
async function worktrees(ctx: PluginHandlerContext, includeSiblings = true) {
  const groups = await groupWorkspaces(ctx);
  const registered = [...groups].flatMap(([root, shared]) => {
    const owner = shared.find((w) => w.worktreeSlug && w.workspaceDirectory === root);
    if (!owner) return [];
    return [
      {
        root,
        id: owner.id,
        reviewOnly: false,
        name: owner.projectDisplayName + " / " + owner.name,
        activity:
          shared
            .flatMap((w) => (w.activityAt ? [w.activityAt] : []))
            .sort()
            .at(-1) ?? null,
        busy: shared.some(
          (w) =>
            w.archivingAt ||
            w.setupStatus === "running" ||
            w.status === "running" ||
            w.status === "needs_input" ||
            w.scripts.some((s) => s.lifecycle === "running"),
        ),
      },
    ];
  });
  if (!includeSiblings) return registered;
  const rows = [...registered];
  // A sibling can still be a Git worktree after its workspace record is archived.
  // Only inventory linked checkouts confirmed by Git. These rows have no cleanup action.
  const seen = new Set<string>();
  for (const example of registered) {
    const parent = dirname(example.root);
    const key = JSON.stringify([parent, groups.get(example.root)?.[0]?.projectId]);
    if (seen.has(key)) continue;
    seen.add(key);
    const result = await run("git", ["-C", example.root, "worktree", "list", "--porcelain", "-z"], {
      timeout: 10000,
    }).catch(() => null);
    if (!result) continue;
    for (const field of result.stdout.split("\0")) {
      if (!field.startsWith("worktree ")) continue;
      const root = field.slice(9);
      if (
        dirname(root) !== parent ||
        groups.has(root) ||
        (await realpath(root).catch(() => null)) !== root
      )
        continue;
      rows.push({
        id: "review-" + createHash("sha256").update(root).digest("hex"),
        root,
        name: basename(root),
        activity: null,
        busy: false,
        reviewOnly: true,
      });
    }
  }
  return rows;
}
async function resolveTree(id: string, ctx: PluginHandlerContext) {
  const row = (await worktrees(ctx, id.startsWith("review-"))).find((w) => w.id === id);
  if (!row || (await realpath(row.root)) !== row.root)
    throw new Error("Worktree moved. Scan again.");
  return row;
}
async function identity(root: string) {
  const target = join(root, "node_modules");
  const stat = await lstat(target, { bigint: true }).catch(() => null);
  if (process.platform !== "linux" || !stat?.isDirectory()) return null;
  const git = async (args: string[]) =>
    (await run("git", ["-C", root, ...args], { timeout: 10000 })).stdout;
  if (
    (await git(["rev-parse", "--show-toplevel"])).trimEnd() !== root ||
    (await git(["ls-files", "--", "node_modules"])).length
  )
    return null;
  const tracked = (
    await git([
      "ls-files",
      "--",
      "package.json",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "yarn.lock",
      "pnpm-lock.yaml",
      "bun.lock",
      "bun.lockb",
    ])
  )
    .trim()
    .split("\n");
  if (!tracked.includes("package.json") || tracked.length < 2) return null;
  for (const name of tracked)
    if (!(await lstat(join(root, name)).catch(() => null))?.isFile()) return null;
  if (!(await git(["check-ignore", "--", "node_modules/"]).catch(() => ""))) return null;
  return [stat.dev, stat.ino, stat.ctimeNs].join("-");
}
async function diskUsage(root: string) {
  if (process.platform === "linux") {
    // One traversal counts hard links once across entries. NUL framing preserves filenames.
    const result = await run("du", ["-akx", "--max-depth=1", "--null", "--", root], {
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024,
    }).catch((error: NodeJS.ErrnoException & { stderr?: string }) => {
      if (
        error.code === "ENOENT" ||
        /unknown option|unrecognized option|invalid option/i.test(error.stderr ?? "")
      )
        return null;
      throw error;
    });
    if (!result) return walkDiskUsage(root);
    return result.stdout
      .split("\0")
      .filter(Boolean)
      .flatMap((record) => {
        const tab = record.indexOf("\t");
        const path = record.slice(tab + 1);
        if (path === root) return [];
        return [{ name: basename(path), bytes: Number(record.slice(0, tab)) * 1024 }];
      })
      .sort((a, b) => b.bytes - a.bytes);
  }
  return walkDiskUsage(root);
}
async function walkDiskUsage(root: string) {
  const device = (await lstat(root, { bigint: true })).dev;
  const linked = new Set<bigint>();
  const until = Date.now() + 120000;
  async function bytes(path: string): Promise<number> {
    if (Date.now() > until) throw new Error("Worktree scan timed out.");
    try {
      const st = await lstat(path, { bigint: true });
      if (st.dev !== device) return 0;
      if (st.nlink > 1n && !st.isDirectory()) {
        if (linked.has(st.ino)) return 0;
        linked.add(st.ino);
      }
      let total = Number(process.platform === "win32" ? st.size : st.blocks * 512n);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        for (const name of await readdir(path)) total += await bytes(join(path, name));
      }
      return total;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }
  const folders = [];
  for (const name of await readdir(root))
    folders.push({ name, bytes: await bytes(join(root, name)) });
  return folders.sort((a, b) => b.bytes - a.bytes);
}
async function checkUse(root: string) {
  const target = join(root, "node_modules");
  const mounts = await readFile("/proc/self/mountinfo", "utf8");
  for (const line of mounts.trim().split("\n")) {
    const mount = line
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
    if (mount === target || mount?.startsWith(target + sep))
      throw new Error("A mounted directory uses this path.");
  }
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const cwd = await readlink(join("/proc", pid, "cwd")).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "EACCES" || err.code === "EPERM") return "";
      throw err;
    });
    if (!cwd) continue;
    const fdDir = join("/proc", pid, "fd");
    const fds = await readdir(fdDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const paths = await Promise.all(
      fds.map((fd) =>
        readlink(join(fdDir, fd)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        }),
      ),
    );
    if (
      cwd === root ||
      cwd.startsWith(root + sep) ||
      paths.some((p) => p === target || p.startsWith(target + sep))
    )
      throw new Error("A process is using this worktree.");
  }
}
export default function contribute(server: PluginServerContext) {
  const cleaning = new Set<string>();
  server.handle(list, (_, ctx) => worktrees(ctx));
  server.handle(measure, async ({ id }, ctx) => {
    const row = await resolveTree(id, ctx);
    const folders = await diskUsage(row.root);
    return {
      bytes: folders.reduce((sum, f) => sum + f.bytes, 0),
      folders: folders.slice(0, 3),
      dependencies: folders.find((f) => f.name === "node_modules")?.bytes ?? 0,
      identity: row.busy || row.reviewOnly ? null : await identity(row.root).catch(() => null),
    };
  });
  server.handle(reclaim, async ({ id, identity: expected }, ctx) => {
    const row = await resolveTree(id, ctx);
    if (row.reviewOnly || row.busy || (await identity(row.root)) !== expected)
      throw new Error("The worktree changed or is active. Scan again.");
    if (cleaning.has(row.root)) throw new Error("Cleanup is already running for this worktree.");
    cleaning.add(row.root);
    try {
      const nested = await run(
        "find",
        [join(row.root, "node_modules"), "-name", ".git", "-print", "-quit"],
        { timeout: 30000 },
      );
      if (nested.stdout) throw new Error("Dependencies contain a nested Git checkout.");
      const latest = await resolveTree(id, ctx);
      if (latest.root !== row.root || latest.busy || latest.reviewOnly)
        throw new Error("The worktree changed or is active.");
      const inside = (path: string) => path === row.root || path.startsWith(row.root + sep);
      let cursor: string | undefined;
      do {
        const page = await ctx.paseo.agents.list({
          includeBackground: true,
          filter: { statuses: ["running", "initializing"] },
          page: { limit: 200, cursor },
        });
        if (page.entries.some(({ agent }) => inside(agent.cwd)))
          throw new Error("An agent is using this worktree.");
        cursor = page.pageInfo.nextCursor ?? undefined;
      } while (cursor);
      const terminals = await ctx.paseo.terminals.list();
      if (terminals.entries.some((t) => inside(t.cwd)))
        throw new Error("A terminal is open in this worktree.");
      await checkUse(row.root);
      if ((await identity(row.root)) !== expected)
        throw new Error("Dependencies changed. Scan again.");
      // Git preserves tracked paths and nested repositories with a single force flag.
      await run("git", ["-C", row.root, "clean", "-fdX", "--", "node_modules/"], {
        timeout: 120000,
      });
      return {
        removed: !(await lstat(join(row.root, "node_modules")).catch(
          (err: NodeJS.ErrnoException) => {
            if (err.code === "ENOENT") return null;
            throw err;
          },
        )),
      };
    } finally {
      cleaning.delete(row.root);
    }
  });
  return () => {};
}
