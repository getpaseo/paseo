import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  readlink,
  stat as fileStat,
  rmdir,
  symlink,
  unlink,
} from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { ownerEndpoint } from "./owner-endpoint.js";

// Only the dedicated listener can mark a connection. HTTP headers and peer addresses carry no authority.
const ownerSockets = new WeakSet<Socket>();
export function isOwnerSocket(socket: Socket): boolean {
  return ownerSockets.has(socket);
}

async function enforceMode(path: string, mode: number) {
  await chmod(path, mode);
  const info = await fileStat(path);
  if (info.uid !== process.getuid?.() || (info.mode & 0o777) !== mode)
    throw new Error("Cannot secure local IPC endpoint");
}

async function prepareUnixSocket(home: string, path: string) {
  await enforceMode(home, 0o700);
  const directory = dirname(path);
  if (directory !== resolve(home)) {
    const parent = dirname(directory);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const stat = await lstat(parent);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("Unsafe IPC directory");
    try {
      await symlink(resolve(home), directory);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        (await readlink(directory)) !== resolve(home)
      )
        throw error;
    }
  }
  await removeStaleSocket(path);
}

export async function removeStaleSocket(path: string) {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!existing) return;
  if (!existing.isSocket()) throw new Error("Refusing to replace non-socket endpoint");
  await new Promise<void>((ok, fail) => {
    const probe = createConnection(path, () => {
      probe.destroy();
      fail(new Error("Owner socket is in use"));
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") {
        ok();
        return;
      }
      fail(error);
    });
  });
  const stale = await lstat(path);
  if (stale.ino !== existing.ino || stale.dev !== existing.dev)
    throw new Error("Owner socket changed during startup");
  await unlink(path);
}

async function restrictPipe(path: string) {
  // libuv exposes no DACL option. Open the pipe with WRITE_DAC and replace
  // its default security descriptor before dispatching any connections.
  await promisify(execFile)(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `
 $ErrorActionPreference = 'Stop'
 $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', '${path.slice(9)}', ([IO.Pipes.PipeAccessRights]::ChangePermissions -bor [IO.Pipes.PipeAccessRights]::ReadWrite), [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
 try {
 $pipe.Connect(5000)
 $acl = [IO.Pipes.PipeSecurity]::new()
 $acl.SetAccessRuleProtection($true,$false)
 $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new([Security.Principal.WindowsIdentity]::GetCurrent().User, [IO.Pipes.PipeAccessRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
 $pipe.SetAccessControl($acl)
 } finally { $pipe.Dispose() }
 `,
    ],
    { windowsHide: true, timeout: 15000 },
  );
}

export async function listenForOwner(home: string, http: HttpServer) {
  const path = ownerEndpoint(home);
  const windows = process.platform === "win32";
  if (!windows) await prepareUnixSocket(home, path);
  let ready = false;
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    // Reject connections opened before the ACL was installed, including the ACL helper itself.
    if (!ready) {
      socket.pause();
      return;
    }
    ownerSockets.add(socket);
    http.emit("connection", socket);
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(path, () => {
      server.off("error", fail);
      ok();
    });
  });
  const close = async () => {
    ready = false;
    for (const socket of clients) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
    if (!windows && dirname(path) !== resolve(home)) {
      await unlink(dirname(path));
      await rmdir(dirname(dirname(path)));
    }
  };
  try {
    if (windows) await restrictPipe(path);
    else await enforceMode(path, 0o600);
    for (const socket of clients) socket.destroy();
    ready = true;
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
