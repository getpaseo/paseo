import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { createSshTunnel } from "./ssh-tunnel.js";
import { createHostTransportFactory } from "./transport.js";

const run = promisify(execFile);
const hasSsh = !spawnSync("ssh", ["-V"]).error;

test.skipIf(!hasSsh)(
  "an SSH peer abort during a pending write closes the tunnel without crashing its caller",
  async () => {
    // Isolate the caller so an unhandled stream error fails this assertion instead
    // of crashing the test worker. Both the TCP peer and OpenSSH are real.
    const { stdout } = await run(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
        import { createServer, createConnection } from 'node:net';
        import { once } from 'node:events';
        import { createSshTunnel } from ${JSON.stringify(new URL("./ssh-tunnel.ts", import.meta.url).href)};

        const remote = createServer(socket => socket.destroy());
        remote.listen(0, '127.0.0.1');
        await once(remote, 'listening');
        const tunnel = await createSshTunnel({
          host: '127.0.0.1', sshPort: remote.address().port, daemonPort: 6767,
        });
        const [host, port] = tunnel.endpoint.split(':');
        const client = createConnection({ host, port: Number(port) });
        client.on('error', () => undefined);
        try {
          const closed = new Promise(resolve => client.once('close', resolve));
          await once(client, 'connect');
          client.write(Buffer.alloc(8 * 1024 * 1024, 65));
          await closed;
          console.log(JSON.stringify({ closed: client.destroyed, failure: tunnel.failureDetail() }));
        } finally {
          client.destroy();
          tunnel.close();
          await new Promise(resolve => remote.close(resolve));
        }
      `,
      ],
      { timeout: 10_000 },
    );
    expect(JSON.parse(stdout)).toEqual({
      closed: true,
      failure: expect.any(String),
    });
    expect(JSON.parse(stdout).failure).not.toBe("");
  },
);

/**
 * A fake `ssh` on the forwarded PATH records the environment it was spawned with,
 * so these tests prove which env reached the real child process.
 */
async function fakeSshEnv(): Promise<{ env: NodeJS.ProcessEnv; spawnedEnvFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-fake-ssh-"));
  cleanupDirs.push(dir);
  const spawnedEnvFile = join(dir, "spawned-env");
  const script = join(dir, "ssh");
  await writeFile(script, `#!/bin/sh\nprintf '%s' "$PASEO_SSH_ENV_MARKER" > "${spawnedEnvFile}"\n`);
  await chmod(script, 0o755);
  return {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}`, PASEO_SSH_ENV_MARKER: "kept" },
    spawnedEnvFile,
  };
}

const cleanupDirs: string[] = [];
afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")(
  "createSshTunnel spawns ssh with the caller's environment",
  async () => {
    const { env, spawnedEnvFile } = await fakeSshEnv();
    const tunnel = await createSshTunnel({ host: "example.test", daemonPort: 6767 }, { env });
    const [host, port] = tunnel.endpoint.split(":");
    const client = createConnection({ host, port: Number(port) });
    client.on("error", () => undefined);
    try {
      await expect.poll(() => readFile(spawnedEnvFile, "utf8").catch(() => null)).toBe("kept");
    } finally {
      client.destroy();
      tunnel.close();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "createHostTransportFactory forwards sshEnv to the ssh process for ssh:// hosts",
  async () => {
    const { env, spawnedEnvFile } = await fakeSshEnv();
    const transport = createHostTransportFactory("ssh://example.test", undefined, {
      sshEnv: env,
    })({ url: "ws://host-connector/ws" });
    transport.onError(() => undefined);
    try {
      await expect.poll(() => readFile(spawnedEnvFile, "utf8").catch(() => null)).toBe("kept");
    } finally {
      transport.close();
    }
  },
);
