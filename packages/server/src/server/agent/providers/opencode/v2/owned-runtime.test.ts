import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import { OpenCodeBridge } from "../bridge.js";
import { provisionLocalBridge } from "./bridge-provisioning.js";
import { V2Runtime } from "./runtime.js";

test("an owned helper uses an installed bridge once and survives catalog refresh", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-owned-opencode-"));
  const config = path.join(root, "config", "opencode");
  const script = path.join(root, "server.cjs");
  const record = path.join(root, "env.json");
  const bridge = new OpenCodeBridge({ paseoHome: root, logger: createTestLogger() });
  await bridge.start();
  const artifact = fileURLToPath(await bridge.materializeV2Plugin());
  await provisionLocalBridge({
    configDirectory: config,
    artifact: path.join(artifact, "server.js"),
  });
  await writeFile(
    script,
    `
    const http = require('node:http');
    require('node:fs').writeFileSync(${JSON.stringify(record)}, process.env.OPENCODE_CONFIG_CONTENT);
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: '2.0.10', pid: process.pid, urls: [], paths: { tmp: '/tmp' } }));
    });
    server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
  `,
  );
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    bridge,
    selection: { kind: "owned" },
    settings: {
      command: { mode: "replace", argv: [process.execPath, script] },
      env: { XDG_CONFIG_HOME: path.join(root, "config"), OPENCODE_CONFIG_CONTENT: "{}" },
    },
  });
  try {
    const first = await runtime.acquire();
    const pid = (await first.client.server.info()).pid;
    expect(JSON.parse(await readFile(record, "utf8"))).toEqual({});
    await first.release();
    const refreshed = await runtime.acquire({ fresh: true });
    expect((await refreshed.client.server.info()).pid).toBe(pid);
    await refreshed.release();
  } finally {
    await runtime.shutdown();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("reports a bridge port change that has not been applied", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-port-"));
  const bridge = new OpenCodeBridge({ paseoHome: root, logger: createTestLogger() });
  await bridge.start();
  const actual = Number(new URL(bridge.sharedV2Connection().baseUrl).port);
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    bridge,
    selection: { kind: "explicit", server: { url: "http://127.0.0.1:1" } },
    settings: { env: { PASEO_OPENCODE_BRIDGE_PORT: actual === 1 ? "2" : "1" } },
  });
  try {
    await expect(runtime.acquire()).rejects.toThrow("restart Paseo to apply the bridge port");
  } finally {
    await runtime.shutdown();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a wrapped caller gets its own helper behind the wrap, and other callers keep the shared one", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-wrap-"));
  const script = path.join(root, "server.cjs");
  const launcher = path.join(root, "launcher.cjs");
  const record = path.join(root, "argv.json");
  await writeFile(
    script,
    `
    const http = require('node:http');
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: '2.0.10', pid: process.pid, urls: [], paths: { tmp: '/tmp' } }));
    });
    server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
  `,
  );
  await writeFile(
    launcher,
    `
    const [, , ...argv] = process.argv;
    // A launcher that needs its profile from the open hook's environment.
    if (!process.env.SANDBOX_PROFILE) process.exit(17);
    require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, profile: process.env.SANDBOX_PROFILE }));
    const child = require('node:child_process').spawn(argv[1], argv.slice(2), { stdio: 'inherit' });
    child.on('exit', (code) => process.exit(code ?? 1));
  `,
  );
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    selection: { kind: "owned" },
    settings: { command: { mode: "replace", argv: [process.execPath, script] } },
  });
  try {
    const shared = await runtime.acquire();
    const wrapped = await runtime.acquire({
      dedicated: {
        wrap: [process.execPath, launcher, "--profile"],
        env: { SANDBOX_PROFILE: "agent" },
      },
    });
    const sharedAgain = await runtime.acquire();

    const sharedPid = (await shared.client.server.info()).pid;
    expect((await wrapped.client.server.info()).pid).not.toBe(sharedPid);
    expect((await sharedAgain.client.server.info()).pid).toBe(sharedPid);
    const launched = JSON.parse(await readFile(record, "utf8"));
    expect(launched.profile).toBe("agent");
    expect(launched.argv.slice(0, 4)).toEqual(["--profile", process.execPath, script, "serve"]);

    const wrappedAgain = wrapped.retain();
    expect(wrapped.releaseStopsServer()).toBe(false);
    await wrappedAgain.release();
    expect(wrapped.releaseStopsServer()).toBe(true);
    await wrapped.release();
    await expect(wrapped.exited).resolves.toBeInstanceOf(Error);
    await shared.release();
    // The shared helper stays up for the next caller after its last lease goes.
    expect(sharedAgain.releaseStopsServer()).toBe(false);
    await sharedAgain.release();
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("refuses to wrap a configured existing server", async () => {
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    selection: { kind: "explicit", server: { url: "http://127.0.0.1:1" } },
  });
  try {
    await expect(
      runtime.acquire({ dedicated: { wrap: ["/opt/sandbox/bin/run"], env: {} } }),
    ).rejects.toThrow("cannot start it behind a launch wrap");
  } finally {
    await runtime.shutdown();
  }
});

test("owned helper does not accumulate abort listeners across 2000 requests and aborts in-flight work on exit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-abort-"));
  const script = path.join(root, "server.cjs");
  await writeFile(
    script,
    `
    const http = require('node:http');
    const server = http.createServer((request, response) => {
      if (request.url === '/api/info') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ version: '2.4.2', pid: process.pid, urls: [], paths: { tmp: '/tmp' } }));
        return;
      }
      if (request.url === '/api/session/active') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({}));
        return;
      }
      if (request.url === '/api/session/hang') {
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
  `,
  );
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  process.on("warning", onWarning);
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    selection: { kind: "owned" },
    settings: { command: { mode: "replace", argv: [process.execPath, script] } },
  });
  const callerAbort = new AbortController();
  const baseline = Array.from({ length: 64 }, () => Buffer.alloc(1024 * 1024, 1));
  try {
    const connection = await runtime.acquire();
    for (let i = 0; i < 2_000; i++) {
      await connection.client.session.active();
    }
    for (let i = 0; i < 400; i++) {
      await connection.client.session.active({ signal: callerAbort.signal });
    }
    expect(baseline.length).toBe(64);
    expect(warnings.filter((w) => w.name === "MaxListenersExceededWarning")).toEqual([]);
    expect(getEventListeners(callerAbort.signal, "abort")).toHaveLength(0);

    const pending = connection.client.session.get({ sessionID: "hang" });
    const pendingError = expect(pending).rejects.toThrow();
    await runtime.shutdown();
    await pendingError;
  } finally {
    process.off("warning", onWarning);
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a later runtime continues on the helper an earlier daemon left, and stops it at the end", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-adopt-"));
  const script = path.join(root, "server.cjs");
  await writeFile(
    script,
    `
    const http = require('node:http');
    const server = http.createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(request.url.includes('active') ? { data: {} } : { version: '2.0.10', pid: process.pid, urls: [], paths: { tmp: '/tmp' } }));
    });
    server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
  `,
  );
  const options = {
    logger: createTestLogger(),
    selection: { kind: "owned" as const },
    settings: { command: { mode: "replace" as const, argv: [process.execPath, script] } },
  };
  const earlier = new V2Runtime(options);
  const later = new V2Runtime(options);
  try {
    const { server } = await earlier.acquire();
    const [first, second] = await Promise.all([
      later.acquire({ adopt: server }),
      later.acquire({ adopt: server }),
    ]);
    expect((await first.client.server.info()).pid).toBe(server?.pid);
    expect(second.server).toEqual(server);
    // Later agents share it too, so an agent that leaves does not stop it.
    await Promise.all([first.release(), second.release()]);
    expect((await later.acquire()).server).toEqual(server);

    await later.shutdown();
    expect((await first.exited).message).toContain("exited");
    await expect(new V2Runtime(options).acquire({ adopt: server })).rejects.toThrow();
  } finally {
    await later.shutdown();
    await earlier.shutdown();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
