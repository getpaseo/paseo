import { afterEach, expect, it } from "vitest";
import type express from "express";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { createTerminalManager, type TerminalManager } from "../terminal/terminal-manager.js";
import { createTerminalActivityRouteHandler } from "./bootstrap.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";

interface MockResponse {
  statusCode: number;
  body: unknown;
  ended: boolean;
  status(code: number): MockResponse;
  json(body: unknown): MockResponse;
  end(): MockResponse;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 25,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createMockResponse(): MockResponse {
  return {
    statusCode: 200,
    body: undefined,
    ended: false,
    status(code: number): MockResponse {
      this.statusCode = code;
      return this;
    },
    json(body: unknown): MockResponse {
      this.body = body;
      this.ended = true;
      return this;
    },
    end(): MockResponse {
      this.ended = true;
      return this;
    },
  };
}

function createMockRequest(input: { body: unknown; remoteAddress?: string }): express.Request {
  return {
    body: input.body,
    socket: {
      remoteAddress: input.remoteAddress ?? "127.0.0.1",
    },
  } as express.Request;
}

let manager: TerminalManager | null = null;
const temporaryDirs: string[] = [];

afterEach(async () => {
  if (manager) {
    const terminalsByCwd = await Promise.all(
      manager.listDirectories().map((cwd) => manager!.getTerminals(cwd)),
    );
    for (const terminal of terminalsByCwd.flat()) {
      await manager.killTerminalAndWait(terminal.id);
    }
    manager.killAll();
    manager = null;
  }
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("accepts terminalId and token reports through the route into the tracker", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "terminal-activity-route-"));
  temporaryDirs.push(cwd);
  const envPath = join(cwd, "activity-env.json");
  manager = createTerminalManager({
    getTerminalActivityUrl: () => "http://127.0.0.1:6767/api/terminal-activity",
  });

  const session = await manager.createTerminal({
    cwd,
    command: process.execPath,
    args: [
      "-e",
      `
        const fs = require("node:fs");
        const envPath = ${JSON.stringify(envPath)};
        fs.writeFileSync(envPath + ".tmp", JSON.stringify({ terminalId: process.env.PASEO_TERMINAL_ID, token: process.env.PASEO_ACTIVITY_TOKEN, url: process.env.PASEO_TERMINAL_ACTIVITY_URL }));
        fs.renameSync(envPath + ".tmp", envPath);
        setInterval(() => {}, 1000);
      `,
    ],
  });
  await waitForCondition(() => existsSync(envPath), 10000);
  const env = JSON.parse(readFileSync(envPath, "utf8")) as {
    terminalId: string;
    token: string;
    url: string;
  };
  const response = createMockResponse();
  const handler = createTerminalActivityRouteHandler(manager);

  await handler(
    createMockRequest({ body: { terminalId: env.terminalId, token: env.token, state: "running" } }),
    response as unknown as express.Response,
    () => undefined,
  );

  expect(env.terminalId).toBe(session.id);
  expect(env.url).toBe("http://127.0.0.1:6767/api/terminal-activity");
  expect(response.statusCode).toBe(204);
  expect(session.getActivity()?.state).toBe("working");

  const idleResponse = createMockResponse();
  await handler(
    createMockRequest({ body: { terminalId: env.terminalId, token: env.token, state: "idle" } }),
    idleResponse as unknown as express.Response,
    () => undefined,
  );
  expect(idleResponse.statusCode).toBe(204);
  expect(session.getActivity()).toMatchObject({ state: "idle", attentionReason: "finished" });
});

it("rejects non-loopback activity reports before token handling", async () => {
  manager = createTerminalManager();
  const response = createMockResponse();
  const handler = createTerminalActivityRouteHandler(manager);

  await handler(
    createMockRequest({
      body: { terminalId: "terminal-1", token: "token", state: "running" },
      remoteAddress: "192.168.1.5",
    }),
    response as unknown as express.Response,
    () => undefined,
  );

  expect(response.statusCode).toBe(403);
});

it("uses one rejection for unknown terminals and wrong tokens", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "terminal-activity-route-"));
  temporaryDirs.push(cwd);
  manager = createTerminalManager();
  const session = await manager.createTerminal({ cwd });
  const handler = createTerminalActivityRouteHandler(manager);
  const unknownResponse = createMockResponse();
  const invalidResponse = createMockResponse();

  await handler(
    createMockRequest({ body: { terminalId: "unknown", token: "bad", state: "running" } }),
    unknownResponse as unknown as express.Response,
    () => undefined,
  );
  await handler(
    createMockRequest({ body: { terminalId: session.id, token: "bad", state: "running" } }),
    invalidResponse as unknown as express.Response,
    () => undefined,
  );

  expect(unknownResponse.statusCode).toBe(403);
  expect(invalidResponse.statusCode).toBe(403);
  expect(unknownResponse.body).toEqual(invalidResponse.body);
});

async function postTerminalActivityRaw(input: {
  port: number;
  body: Buffer;
  contentEncoding?: string;
}): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const headers: Record<string, string | number> = {
      "content-type": "application/json",
      "content-length": input.body.byteLength,
    };
    if (input.contentEncoding) {
      headers["content-encoding"] = input.contentEncoding;
    }

    const req = http.request(
      {
        host: "127.0.0.1",
        port: input.port,
        path: "/api/terminal-activity",
        method: "POST",
        headers,
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.once("error", reject);
    req.end(input.body);
  });
}

it("rejects compressed request bodies on /api/terminal-activity with 415 without affecting daemon health", async () => {
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    relayEnabled: false,
    lazyTerminalWorker: true,
  });

  try {
    const payload = Buffer.from(
      JSON.stringify({ terminalId: "unknown", token: "bad", state: "running" }),
      "utf8",
    );
    const validGzip = gzipSync(payload);
    const trailingBytesGzip = Buffer.concat([validGzip, Buffer.from("trailing-bytes", "utf8")]);
    const malformedGzip = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff]);

    expect(
      await postTerminalActivityRaw({
        port: daemon.port,
        body: validGzip,
        contentEncoding: "gzip",
      }),
    ).toBe(415);

    expect(
      await postTerminalActivityRaw({
        port: daemon.port,
        body: trailingBytesGzip,
        contentEncoding: "gzip",
      }),
    ).toBe(415);

    expect(
      await postTerminalActivityRaw({
        port: daemon.port,
        body: malformedGzip,
        contentEncoding: "gzip",
      }),
    ).toBe(415);

    // Uncompressed JSON requests and health checks continue working normally.
    expect(
      await postTerminalActivityRaw({
        port: daemon.port,
        body: payload,
      }),
    ).toBe(403);

    const healthResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/health`);
    expect(healthResponse.status).toBe(200);
  } finally {
    await daemon.close();
  }
});
