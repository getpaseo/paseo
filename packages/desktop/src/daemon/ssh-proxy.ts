import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import {
  buildSshTunnelArgs,
  DEFAULT_SSH_DAEMON_PORT,
  validatePort,
  validateSshHost,
} from "@getpaseo/protocol/ssh-transport";
import { stripLinuxDesktopRuntimeEnv } from "@getpaseo/server/process";
import { loginShellEnv } from "../login-shell-env.js";

export interface SshProxyTarget {
  host: string;
  sshPort?: number;
  daemonPort?: number;
}

export interface SshProxyEndpoint {
  url: string;
  close: () => void;
  failureDetail: () => string | null;
}

const WS_ENDPOINT_PATH = "/ws";
const SSH_STDERR_LIMIT = 8192;

export function buildSshProxyArgs(target: SshProxyTarget): string[] {
  const host = validateSshHost(target.host);
  const sshPort =
    target.sshPort !== undefined ? validatePort(target.sshPort, "SSH port") : undefined;
  const daemonPort =
    target.daemonPort !== undefined
      ? validatePort(target.daemonPort, "Daemon port")
      : DEFAULT_SSH_DAEMON_PORT;

  return buildSshTunnelArgs({
    host,
    ...(sshPort !== undefined ? { sshPort } : {}),
    daemonPort,
  });
}

function formatSshFailure(
  stderr: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  const detail = stderr.trim();
  if (detail) return detail;
  if (signal) return `ssh exited with signal ${signal}`;
  return `ssh exited with code ${code ?? "unknown"}`;
}

export function resolveSshFailureDetail(failure: string | null, stderr: string): string | null {
  return failure ?? (stderr.trim() || null);
}

export function buildSshSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  stripLinuxDesktopRuntimeEnv(env, { platform });
  return env;
}

/** The environment for every `ssh` Desktop runs: the user's own, once their shell has set it. */
export async function resolveSshSpawnEnv(): Promise<NodeJS.ProcessEnv> {
  return buildSshSpawnEnv(await loginShellEnv.whenReady());
}

export async function createSshProxy(target: SshProxyTarget): Promise<SshProxyEndpoint> {
  const sshArgs = buildSshProxyArgs(target);
  const env = await resolveSshSpawnEnv();
  let server: Server | null = null;
  let socket: Socket | null = null;
  let child: ChildProcessWithoutNullStreams | null = null;
  let stderr = "";
  let failure: string | null = null;

  function close(): void {
    server?.close();
    server = null;
    socket?.destroy();
    socket = null;
    if (child && !child.killed) {
      child.kill();
    }
    child = null;
  }

  return new Promise((resolve, reject) => {
    server = createServer((acceptedSocket) => {
      socket = acceptedSocket;
      server?.close();
      server = null;

      child = spawn("ssh", sshArgs, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stdin.on("error", () => undefined);
      child.stderr.on("data", (chunk: Buffer | string) => {
        stderr = `${stderr}${chunk.toString()}`.slice(-SSH_STDERR_LIMIT);
      });
      child.on("error", (error) => {
        failure = error.message;
        acceptedSocket.destroy(error);
      });
      child.on("exit", (code, signal) => {
        if (code !== 0 || signal) {
          failure = formatSshFailure(stderr, code, signal);
        }
        acceptedSocket.destroy(failure ? new Error(failure) : undefined);
      });

      acceptedSocket.on("error", () => undefined);
      acceptedSocket.on("close", () => {
        if (child && !child.killed) {
          child.kill();
        }
      });
      acceptedSocket.pipe(child.stdin);
      child.stdout.pipe(acceptedSocket);
    });
    server.once("error", (error) => {
      close();
      reject(error);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server?.address();
      if (!address || typeof address === "string") {
        close();
        reject(new Error("Failed to allocate the Remote SSH proxy port."));
        return;
      }
      resolve({
        url: `ws://127.0.0.1:${address.port}${WS_ENDPOINT_PATH}`,
        close,
        failureDetail: () => resolveSshFailureDetail(failure, stderr),
      });
    });
  });
}
