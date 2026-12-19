import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { Socket } from "node:net";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createHostChannelTransport } from "@getpaseo/client/node";
import { ConnectionOfferSchema } from "@getpaseo/protocol/connection-offer";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import {
  DEFAULT_FRAME_COMPRESSION_MIN_BYTES,
  FRAME_CODEC_DEFLATE_RAW,
  type FrameCodec,
} from "@getpaseo/protocol/frame-transport";
import { createNodeDeflateRawCodec } from "@getpaseo/protocol/node-frame-codec";
import { createWebDeflateRawCodec } from "@getpaseo/protocol/web-frame-codec";
import { describe, expect, test } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { generateLocalPairingOffer } from "../pairing-offer.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

interface WireStats {
  outboundFrames: Array<{
    isBinary: boolean;
    bytes: number;
    opcode: number | null;
    flags: number | null;
  }>;
  inboundFrames: Array<{
    isBinary: boolean;
    bytes: number;
    opcode: number | null;
    flags: number | null;
  }>;
  totalOutboundBytes: number;
  totalInboundBytes: number;
  reset: () => void;
}

function createMeteredWebSocketFactory(): {
  webSocketFactory: (url: string) => WebSocket;
  stats: WireStats;
} {
  const stats: WireStats = {
    outboundFrames: [],
    inboundFrames: [],
    totalOutboundBytes: 0,
    totalInboundBytes: 0,
    reset() {
      stats.outboundFrames = [];
      stats.inboundFrames = [];
      stats.totalOutboundBytes = 0;
      stats.totalInboundBytes = 0;
    },
  };

  const toBuffer = (data: unknown): Buffer => {
    if (data instanceof Buffer) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return Buffer.from(String(data));
  };

  const inspect = (
    data: unknown,
  ): { isBinary: boolean; bytes: number; opcode: number | null; flags: number | null } => {
    if (typeof data === "string") {
      return { isBinary: false, bytes: Buffer.byteLength(data, "utf8"), opcode: null, flags: null };
    }
    const buf = toBuffer(data);
    return {
      isBinary: true,
      bytes: buf.byteLength,
      opcode: buf.byteLength > 0 ? buf[0]! : null,
      flags: buf.byteLength > 3 ? buf[3]! : null,
    };
  };

  const webSocketFactory = (url: string): WebSocket => {
    const ws = new WebSocket(url);
    const origSend = ws.send.bind(ws);
    ws.send = ((data: Parameters<WebSocket["send"]>[0], ...rest: unknown[]) => {
      const entry = inspect(data);
      stats.outboundFrames.push(entry);
      stats.totalOutboundBytes += entry.bytes;
      return (origSend as (...args: unknown[]) => unknown)(data, ...rest);
    }) as WebSocket["send"];

    ws.on("message", (data, isBinary) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
      const entry = isBinary
        ? {
            isBinary: true,
            bytes: buf.byteLength,
            opcode: buf.byteLength > 0 ? buf[0]! : null,
            flags: buf.byteLength > 3 ? buf[3]! : null,
          }
        : { isBinary: false, bytes: buf.byteLength, opcode: null, flags: null };
      stats.inboundFrames.push(entry);
      stats.totalInboundBytes += entry.bytes;
    });
    return ws;
  };

  return { webSocketFactory, stats };
}

/**
 * Deterministic TypeScript-shaped text. It compresses like real source code (about 0.27 with
 * deflate-raw) without depending on files in this repo, which change and differ in line endings.
 */
function sourceFixture(chars: number, seed = 1): string {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state >>> 8;
  };
  const words = [
    "const",
    "return",
    "await",
    "transport",
    "frame",
    "codec",
    "message",
    "session",
    "if",
    "export",
    "function",
    "client",
    "daemon",
    "bytes",
    "payload",
    "encode",
    "decode",
    "error",
    "handler",
    "queue",
    "=",
    "(",
    ")",
    "{",
    "}",
    "=>",
  ];
  const lines: string[] = [];
  let length = 0;
  while (length < chars) {
    const tokens: string[] = [];
    const count = 3 + (next() % 8);
    for (let i = 0; i < count; i++) {
      const word = words[next() % words.length]!;
      tokens.push(next() % 4 === 0 ? `${word}${next() % 1000}` : word);
    }
    const line = `${"  ".repeat(next() % 4)}${tokens.join(" ")};`;
    lines.push(line);
    length += line.length + 1;
  }
  return lines.join("\n").slice(0, chars);
}

function diffMarker(lineIndex: number): string {
  if (lineIndex % 7 === 0) return "+";
  if (lineIndex % 11 === 0) return "-";
  return " ";
}

/** Wire frames that a codec compressed (FrameTransport opcode 0x31 with the ENCODED flag). */
function isEncodedFrame(frame: { opcode: number | null; flags: number | null }): boolean {
  return frame.opcode === 0x31 && ((frame.flags ?? 0) & 0x04) !== 0;
}

const nodeMajor = Number((process.versions.node ?? "0").split(".")[0] ?? "0");
const shouldRunRelayE2e = process.env.FORCE_RELAY_E2E === "1" || nodeMajor < 25;

describe("FrameTransport deflate-raw E2E", () => {
  test("negotiates deflate-raw with Node and Web codecs, leaves hello/server_info/small frames uncompressed, skips loopback by default, and interoperates with legacy clients", async () => {
    const daemon = await createTestPaseoDaemon();
    const clients: DaemonClient[] = [];
    try {
      const webCodec = createWebDeflateRawCodec();
      expect(webCodec).not.toBeNull();

      const agent = await (async () => {
        const setup = new DaemonClient({
          url: `ws://127.0.0.1:${daemon.port}/ws`,
          clientId: "setup-client",
          reconnect: { enabled: false },
        });
        clients.push(setup);
        await setup.connect();
        return setup.createAgent({ provider: "claude", cwd: daemon.workDir });
      })();

      const slice = sourceFixture(60_000);
      await daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: slice,
      });

      // Loopback connections advertise codecs only when the caller lists them explicitly.
      const advertise = { frame_codecs: [FRAME_CODEC_DEFLATE_RAW] };
      const runWith = async (
        label: string,
        frameCodecs?: readonly FrameCodec[],
        capabilities?: typeof advertise,
      ) => {
        const metered = createMeteredWebSocketFactory();
        const client = new DaemonClient({
          url: `ws://127.0.0.1:${daemon.port}/ws`,
          clientId: `e2e-${label}`,
          webSocketFactory: metered.webSocketFactory,
          ...(frameCodecs ? { frameCodecs } : {}),
          ...(capabilities ? { capabilities } : {}),
          reconnect: { enabled: false },
        });
        clients.push(client);
        await client.connect();

        // Handshake frames (hello + server_info) must ALWAYS be uncompressed JSON text
        expect(metered.stats.outboundFrames[0]?.isBinary).toBe(false);
        expect(metered.stats.inboundFrames[0]?.isBinary).toBe(false);

        // Small frame (ping/pong) must remain uncompressed
        metered.stats.reset();
        await client.ping();
        expect(metered.stats.outboundFrames.every((f) => !f.isBinary)).toBe(true);
        expect(metered.stats.inboundFrames.every((f) => !f.isBinary)).toBe(true);

        // Large timeline fetch
        metered.stats.reset();
        const timeline = await client.fetchAgentTimeline(agent.id, { projection: "canonical" });
        const matched = timeline.entries.find(
          (row) => row.item.type === "assistant_message" && row.item.text === slice,
        );
        expect(matched).toBeDefined();
        const timelineInboundBytes = metered.stats.totalInboundBytes;
        const usedCompressedFrame = metered.stats.inboundFrames.some(isEncodedFrame);

        // Incompressible random binary upload must fall through uncompressed
        metered.stats.reset();
        const randomBuf = new Uint8Array(randomBytes(64 * 1024));
        const upload = await client.uploadFile({
          fileName: `${label}-random.bin`,
          mimeType: "application/octet-stream",
          bytes: randomBuf,
        });
        expect(upload.error).toBeNull();
        expect(upload.file?.size).toBe(randomBuf.byteLength);
        const compressedRandomUpload = metered.stats.outboundFrames.some(isEncodedFrame);

        return { timelineInboundBytes, usedCompressedFrame, compressedRandomUpload };
      };

      const legacy = await runWith("legacy", undefined);
      const loopback = await runWith("loopback", [createNodeDeflateRawCodec()]);
      const nodeRes = await runWith("node", [createNodeDeflateRawCodec()], advertise);
      const webRes = await runWith("web", [webCodec!], advertise);

      expect(legacy.usedCompressedFrame).toBe(false);
      expect(loopback.usedCompressedFrame).toBe(false);
      expect(nodeRes.usedCompressedFrame).toBe(true);
      expect(webRes.usedCompressedFrame).toBe(true);

      // Both Node and Web codecs must cut wire bytes to < 35% of the raw timeline text
      expect(nodeRes.timelineInboundBytes).toBeLessThan(slice.length * 0.35);
      expect(webRes.timelineInboundBytes).toBeLessThan(slice.length * 0.35);

      // Random upload must NOT be sent with ENCODED flag
      expect(nodeRes.compressedRandomUpload).toBe(false);
      expect(webRes.compressedRandomUpload).toBe(false);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await daemon.close();
    }
  }, 60_000);

  test("answers a hello that advertises a codec with server_info as plain text, even when server_info is large enough to compress", async () => {
    const daemon = await createTestPaseoDaemon();
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
    try {
      await once(socket, "open");
      const reply = once(socket, "message");
      socket.send(
        JSON.stringify({
          type: "hello",
          clientId: "server-info-plain-text",
          clientType: "cli",
          protocolVersion: 1,
          capabilities: { binary_chunking_v1: true, frame_codecs: [FRAME_CODEC_DEFLATE_RAW] },
        }),
      );
      const [data, isBinary] = (await reply) as [Buffer, boolean];

      // The client selects its codec from server_info, and the relay E2EE downgrade check reads
      // server_info as text, so it must arrive before the negotiated codec applies.
      expect(isBinary).toBe(false);
      expect(data.byteLength).toBeGreaterThanOrEqual(DEFAULT_FRAME_COMPRESSION_MIN_BYTES);
      expect(JSON.parse(data.toString("utf8"))).toMatchObject({
        type: "session",
        message: {
          type: "status",
          payload: { status: "server_info", features: { frameCodecs: [FRAME_CODEC_DEFLATE_RAW] } },
        },
      });
    } finally {
      socket.terminate();
      await daemon.close();
    }
  }, 30_000);

  test("applies compressed requests the daemon received before the client dropped the connection", async () => {
    const daemon = await createTestPaseoDaemon();
    try {
      const setup = new DaemonClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        clientId: "abrupt-setup",
        reconnect: { enabled: false },
      });
      await setup.connect();
      const agent = await setup.createAgent({ provider: "claude", cwd: daemon.workDir });
      await setup.close();

      const attempts = 20;
      for (let attempt = 0; attempt < attempts; attempt++) {
        let requestWritten!: () => void;
        const written = new Promise<void>((resolve) => {
          requestWritten = resolve;
        });
        let connected = false;
        // A socket error (here, a frame with reserved bits set) reaches the daemon as error
        // followed by close; a terminated connection reaches it as close alone.
        const dropWithError = attempt % 4 >= 2;
        const client = new DaemonClient({
          url: `ws://127.0.0.1:${daemon.port}/ws`,
          clientId: `abrupt-${attempt}`,
          frameCodecs: [createNodeDeflateRawCodec()],
          capabilities: { frame_codecs: [FRAME_CODEC_DEFLATE_RAW] },
          webSocketFactory: (url: string) => {
            const socket = new WebSocket(url);
            const send = socket.send.bind(socket);
            socket.send = ((data: Parameters<WebSocket["send"]>[0], ...rest: unknown[]) => {
              (send as (...args: unknown[]) => void)(data, ...rest);
              if (!connected) return;
              // Process exit, app kill, or a dropped TCP connection right after the write.
              const raw = (socket as unknown as { _socket: Socket })._socket;
              if (dropWithError) {
                raw.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));
                requestWritten();
                return;
              }
              // End with a FIN and no close frame, then wait for the daemon's FIN. A reset
              // (terminate() with unread incoming data) makes Windows discard bytes the daemon
              // has not read yet, so the request would never reach it.
              raw.once("close", requestWritten);
              raw.end();
            }) as WebSocket["send"];
            return socket;
          },
          reconnect: { enabled: false },
        });
        await client.connect();
        connected = true;
        // ~1.5 KB crosses the compression threshold and decodes on the event loop;
        // 300 KB decodes on the libuv threadpool and finishes after the socket closed.
        const labelBytes = attempt % 2 === 0 ? 1_500 : 300_000;
        void client
          .updateAgent(agent.id, { labels: { [`attempt-${attempt}`]: "x".repeat(labelBytes) } })
          .catch(() => undefined);
        await written;
        await client.close();
      }

      const appliedAttempts = () =>
        Object.keys(daemon.daemon.agentManager.getAgent(agent.id)?.labels ?? {}).filter((key) =>
          key.startsWith("attempt-"),
        ).length;
      // Half the requests decode 300 KB on the threadpool; a loaded Windows runner had 19 of 20
      // applied after 10 s and 6 of 20 on another run.
      await expect.poll(appliedAttempts, { timeout: 30_000 }).toBe(attempts);
    } finally {
      await daemon.close();
    }
  }, 90_000);

  test("daemon rejects a decompression bomb with close code 1002 while staying healthy for other clients", async () => {
    const daemon = await createTestPaseoDaemon();
    let healthy: DaemonClient | undefined;
    try {
      healthy = new DaemonClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        clientId: "healthy-peer",
        frameCodecs: [createNodeDeflateRawCodec()],
        reconnect: { enabled: false },
      });
      await healthy.connect();

      const attacker = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
      await once(attacker, "open");
      attacker.send(
        JSON.stringify({
          type: "hello",
          clientId: "bomb-attacker",
          clientType: "cli",
          protocolVersion: 1,
          capabilities: {
            binary_chunking_v1: true,
            frame_codecs: [FRAME_CODEC_DEFLATE_RAW],
          },
        }),
      );
      // Wait for server_info before sending the bomb
      await once(attacker, "message");

      // 110 MiB zeros (> 100 MiB MAX_WEBSOCKET_MESSAGE_BYTES) compresses to ~110 KB
      const bomb = deflateRawSync(Buffer.alloc(110 * 1024 * 1024), { level: 9 });
      expect(bomb.byteLength).toBeLessThan(200 * 1024);
      const wire = new Uint8Array(4 + bomb.byteLength);
      wire.set([0x31, 1, 0, 0x07]);
      wire.set(bomb, 4);

      const closed = once(attacker, "close");
      attacker.send(wire);
      const [code] = (await closed) as [number, Buffer];
      expect(code).toBe(1002);

      // Healthy client remains connected and responsive
      await healthy.ping();
    } finally {
      await healthy?.close();
      await daemon.close();
    }
  }, 30_000);

  test("client rejects a decompression bomb from a malicious server with close code 4003 (async Web codec)", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const address = wss.address();
    if (!address || typeof address === "string") throw new Error("Missing server address");

    const closeCodes: number[] = [];
    const advertised: unknown[] = [];
    const serverInfo = (hostname: string) =>
      JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "malicious-srv",
            hostname,
            version: "0.19.1",
            features: {
              binaryChunkingV1: true,
              frameCodecs: [FRAME_CODEC_DEFLATE_RAW],
            },
          },
        },
      });
    const encodedText = (text: string, raw = Buffer.from(text, "utf8")) => {
      const body = deflateRawSync(raw, { level: 9 });
      const wire = new Uint8Array(4 + body.byteLength);
      wire.set([0x31, 1, 0, 0x07]);
      wire.set(body, 4);
      return wire;
    };
    // A valid compressed frame proves the codec negotiated before the bomb tests its limit.
    const validHostname = `compressed-${"x".repeat(4096)}`;
    const sendBombAfterHello = (ws: WebSocket, hello: Buffer) => {
      advertised.push(JSON.parse(hello.toString("utf8")).capabilities?.frame_codecs);
      ws.send(serverInfo("malicious"));
      ws.send(encodedText(serverInfo(validHostname)));
      // 110 MiB zero-filled zip bomb (~110 KB on wire)
      ws.send(encodedText("", Buffer.alloc(110 * 1024 * 1024)));
    };
    const handleConnection = (ws: WebSocket) => {
      ws.on("close", (code) => closeCodes.push(code));
      ws.once("message", (data: Buffer) => sendBombAfterHello(ws, data));
    };
    wss.on("connection", handleConnection);

    const webCodec = createWebDeflateRawCodec();
    expect(webCodec).not.toBeNull();
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${address.port}`,
      clientId: "victim-client",
      frameCodecs: [webCodec!],
      // Loopback connections advertise codecs only when the caller lists them.
      capabilities: { frame_codecs: [FRAME_CODEC_DEFLATE_RAW] },
      reconnect: { enabled: false },
    });
    const hostnames: string[] = [];
    client.subscribeRawMessages((message) => {
      if (message.type === "status" && message.payload.status === "server_info") {
        hostnames.push(String(message.payload.hostname));
      }
    });
    try {
      await client.connect();
      // The client inflates ~100 MiB before it hits the limit; a loaded Windows runner took 10.8 s.
      await expect.poll(() => closeCodes[0], { timeout: 25_000 }).toBe(4003);
      expect(advertised).toEqual([[FRAME_CODEC_DEFLATE_RAW]]);
      expect(hostnames).toContain(validHostname);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  }, 45_000);

  (shouldRunRelayE2e ? test : test.skip)(
    "measures real wire bytes and latency over local E2EE relay (ProtectedChannel Noise_NK) on Paseo-shaped workloads",
    async () => {
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
      const relayDir = path.resolve(repoRoot, "packages/relay");
      const child: ChildProcess = spawn(
        process.execPath,
        [
          "--experimental-vm-modules",
          path.resolve(repoRoot, "node_modules/wrangler/wrangler-dist/cli.js"),
          "dev",
          "--local",
          "--ip",
          "127.0.0.1",
          "--port",
          "0",
          "--live-reload=false",
          "--show-interactive-dev-session=false",
          "--var",
          "PASEO_RELAY_UPSTREAM:",
        ],
        {
          cwd: relayDir,
          env: { ...process.env },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const stopRelay = async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
      };

      let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
      try {
        const relayPort = await new Promise<number>((resolve, reject) => {
          let out = "";
          const timer = setTimeout(
            () => reject(new Error(`Relay startup timeout:\n${out}`)),
            60_000,
          );
          const onData = (chunk: Buffer) => {
            out += chunk.toString("utf8");
            const m = /Ready on http:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(out);
            if (m) {
              clearTimeout(timer);
              resolve(Number(m[1]));
            }
          };
          child.stdout?.on("data", onData);
          child.stderr?.on("data", onData);
          child.once("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`Relay exited early (${code}):\n${out}`));
          });
        });

        daemon = await createTestPaseoDaemon({
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${relayPort}`,
          relayUseTls: false,
          relayPublicUseTls: false,
        });
        const pairing = await generateLocalPairingOffer({
          paseoHome: daemon.paseoHome,
          relayEnabled: true,
          relayEndpoint: daemon.config.relayEndpoint,
          includeQr: false,
        });
        const marker = "#offer=";
        const offerJson = Buffer.from(
          pairing.url!.slice(pairing.url!.indexOf(marker) + marker.length),
          "base64url",
        ).toString("utf8");
        const offer = ConnectionOfferSchema.parse(JSON.parse(offerJson));
        const relayUrl = buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId: offer.serverId,
          role: "client",
        });

        const timelineTexts = Array.from({ length: 8 }, (_, i) => sourceFixture(24_000, i + 1));
        const gitDiffText = sourceFixture(220_000, 99)
          .split("\n")
          .map((line, i) => `${diffMarker(i)}${line}`)
          .join("\n");
        const largeFileContent = sourceFixture(311_000, 7);
        await writeFile(path.join(daemon.workDir, "large-file.ts"), largeFileContent, "utf8");
        const base64Image = randomBytes(150 * 1024).toString("base64");
        const randomUploadBytes = new Uint8Array(randomBytes(200 * 1024));

        const seedClient = new DaemonClient({
          url: `ws://127.0.0.1:${daemon.port}/ws`,
          clientId: "bench-seed",
          reconnect: { enabled: false },
        });
        await seedClient.connect();
        const timelineAgent = await seedClient.createAgent({
          provider: "claude",
          cwd: daemon.workDir,
        });
        let expectedTimelineChars = 0;
        for (let i = 0; i < timelineTexts.length; i++) {
          expectedTimelineChars += timelineTexts[i]!.length;
          await daemon.daemon.agentManager.appendTimelineItem(timelineAgent.id, {
            type: i % 2 === 0 ? "user_message" : "assistant_message",
            text: timelineTexts[i]!,
          });
        }
        const diffAgent = await seedClient.createAgent({
          provider: "claude",
          cwd: daemon.workDir,
        });
        await daemon.daemon.agentManager.appendTimelineItem(diffAgent.id, {
          type: "assistant_message",
          text: gitDiffText,
        });
        await seedClient.close();

        interface Measurement {
          name: string;
          bytes: number;
          wallMs: number;
          cpuMs: number;
        }
        const sumTimelineChars = (
          entries: Array<{ item: { type: string; text?: string } }>,
        ): number => {
          let total = 0;
          for (const entry of entries) {
            if (entry.item.type === "assistant_message" || entry.item.type === "user_message") {
              total += entry.item.text?.length ?? 0;
            }
          }
          return total;
        };
        const hasAssistantTextOfLength = (
          entries: Array<{ item: { type: string; text?: string } }>,
          length: number,
        ): boolean => {
          for (const entry of entries) {
            if (entry.item.type === "assistant_message" && entry.item.text?.length === length) {
              return true;
            }
          }
          return false;
        };
        const runProfile = async (label: string, frameCodecs?: readonly FrameCodec[]) => {
          const metered = createMeteredWebSocketFactory();
          const client = new DaemonClient({
            url: relayUrl,
            clientId: `relay-bench-${label}`,
            webSocketFactory: metered.webSocketFactory,
            e2ee: { enabled: true, daemonPublicKeyB64: offer.daemonPublicKeyB64 },
            ...(frameCodecs ? { frameCodecs } : {}),
            reconnect: { enabled: false },
          });
          await client.connect();
          try {
            await client.ping();
            // The send acknowledgment can arrive before the foreground turn ends.
            const promptAgent = await client.createAgent({
              provider: "claude",
              cwd: daemon.workDir,
            });
            const measure = async (name: string, fn: () => Promise<void>): Promise<Measurement> => {
              metered.stats.reset();
              const cpu0 = process.cpuUsage();
              const t0 = performance.now();
              await fn();
              const wallMs = performance.now() - t0;
              const cpu = process.cpuUsage(cpu0);
              return {
                name,
                bytes: metered.stats.totalOutboundBytes + metered.stats.totalInboundBytes,
                wallMs,
                cpuMs: (cpu.user + cpu.system) / 1000,
              };
            };

            const rows: Measurement[] = [];
            rows.push(
              await measure("Timeline sync (8 x 24 KB source text)", async () => {
                const res = await client.fetchAgentTimeline(timelineAgent.id, {
                  projection: "canonical",
                });
                expect(sumTimelineChars(res.entries)).toBeGreaterThanOrEqual(expectedTimelineChars);
              }),
            );
            rows.push(
              await measure("Git diff (220 KB in timeline)", async () => {
                const res = await client.fetchAgentTimeline(diffAgent.id, {
                  projection: "canonical",
                });
                expect(hasAssistantTextOfLength(res.entries, gitDiffText.length)).toBe(true);
              }),
            );
            rows.push(
              await measure("File read (311 KB source file via binary stream)", async () => {
                const res = await client.readFile(daemon.workDir, "large-file.ts");
                expect(res.bytes.byteLength).toBe(Buffer.byteLength(largeFileContent, "utf8"));
              }),
            );
            rows.push(
              await measure("Base64 PNG in JSON prompt (150 KB raw)", async () => {
                await client.sendMessage(promptAgent.id, "Inspect screenshot", {
                  images: [{ data: base64Image, mimeType: "image/png" }],
                });
              }),
            );
            rows.push(
              await measure("Random binary upload (200 KB incompressible)", async () => {
                const res = await client.uploadFile({
                  fileName: `rand-${label}.bin`,
                  mimeType: "application/octet-stream",
                  bytes: randomUploadBytes,
                });
                expect(res.error).toBeNull();
                expect(res.file?.size).toBe(randomUploadBytes.byteLength);
              }),
            );
            rows.push(
              await measure("Small frames (10x ping/pong)", async () => {
                for (let i = 0; i < 10; i++) await client.ping();
              }),
            );
            return rows;
          } finally {
            await client.close();
          }
        };

        const baseline = await runProfile("baseline", undefined);
        const nodeRes = await runProfile("node", [createNodeDeflateRawCodec()]);
        const webCodec = createWebDeflateRawCodec();
        expect(webCodec).not.toBeNull();
        const webRes = await runProfile("web", [webCodec!]);

        const fmtKB = (b: number) => `${(b / 1024).toFixed(1)} KB`;
        const pct = (after: number, before: number) =>
          `${(((after - before) / before) * 100).toFixed(1)}%`;

        // eslint-disable-next-line no-console
        console.log("\n=== LIVE E2EE RELAY WIRE BENCHMARK (ProtectedChannel Noise_NK) ===");
        for (let i = 0; i < baseline.length; i++) {
          const b = baseline[i]!;
          const n = nodeRes[i]!;
          const w = webRes[i]!;
          // eslint-disable-next-line no-console
          console.log(
            `${b.name} | base=${fmtKB(b.bytes)} | node=${fmtKB(n.bytes)} (${pct(n.bytes, b.bytes)}) | web=${fmtKB(w.bytes)} (${pct(w.bytes, b.bytes)}) | wallMs=${b.wallMs.toFixed(1)}/${n.wallMs.toFixed(1)}/${w.wallMs.toFixed(1)} | cpuMs=${b.cpuMs.toFixed(1)}/${n.cpuMs.toFixed(1)}/${w.cpuMs.toFixed(1)}`,
          );
        }

        // Compressed wire bytes are measured against the raw payload, so a change to how the
        // uncompressed path frames bytes cannot move the bar. Source text compresses to ~0.27.
        for (const res of [nodeRes, webRes]) {
          expect(res[0]!.bytes).toBeLessThan(expectedTimelineChars * 0.35);
          expect(res[1]!.bytes).toBeLessThan(gitDiffText.length * 0.35);
          expect(res[2]!.bytes).toBeLessThan(largeFileContent.length * 0.35);
          // Base64 carries 6 bits per byte, so deflate saves about a quarter of it.
          expect(res[3]!.bytes).toBeLessThan(base64Image.length * 0.8);
        }
        // Incompressible random upload should not expand (< 1% overhead)
        expect(nodeRes[4]!.bytes).toBeLessThanOrEqual(baseline[4]!.bytes * 1.01);
        // Small frames (ping/pong) must stay uncompressed (within requestId/timestamp variance)
        expect(Math.abs(nodeRes[5]!.bytes - baseline[5]!.bytes)).toBeLessThanOrEqual(64);
        expect(Math.abs(webRes[5]!.bytes - baseline[5]!.bytes)).toBeLessThanOrEqual(64);
      } finally {
        await daemon?.close();
        await stopRelay();
      }
    },
    120_000,
  );

  test("compresses large timeline and file reads across a routed host channel with Web Streams codec", async () => {
    let originDaemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    let targetDaemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    const clients: DaemonClient[] = [];
    try {
      originDaemon = await createTestPaseoDaemon();
      targetDaemon = await createTestPaseoDaemon();
      const webCodec = createWebDeflateRawCodec();
      expect(webCodec).not.toBeNull();

      // Seed target daemon with a large timeline message and a large text file
      const seedTarget = new DaemonClient({
        url: `ws://127.0.0.1:${targetDaemon.port}/ws`,
        clientId: "routed-seed-target",
        reconnect: { enabled: false },
      });
      clients.push(seedTarget);
      await seedTarget.connect();
      const targetAgent = await seedTarget.createAgent({
        provider: "claude",
        cwd: targetDaemon.workDir,
      });
      const largeText = sourceFixture(48_000);
      await targetDaemon.daemon.agentManager.appendTimelineItem(targetAgent.id, {
        type: "assistant_message",
        text: largeText,
      });
      await writeFile(path.join(targetDaemon.workDir, "routed-sample.ts"), largeText, "utf8");

      // Register target daemon on origin daemon and wait for the host link to come online.
      // The origin session is loopback, so it carries routed frames without compressing them.
      const originWire = createMeteredWebSocketFactory();
      const originClient = new DaemonClient({
        url: `ws://127.0.0.1:${originDaemon.port}/ws`,
        clientId: "routed-origin-client",
        frameCodecs: [webCodec!],
        webSocketFactory: originWire.webSocketFactory,
        reconnect: { enabled: false },
      });
      clients.push(originClient);
      await originClient.connect();
      const added = await originClient.addHost({
        connection: `127.0.0.1:${targetDaemon.port}`,
        label: "Routed Target",
      });
      const findHost = async () => {
        const { hosts } = await originClient.listHosts();
        for (const row of hosts) {
          if (row.registrationId === added.registrationId) return row;
        }
        return undefined;
      };
      await expect.poll(async () => (await findHost())?.status, { timeout: 15_000 }).toBe("online");
      const targetServerId = (await findHost())!.serverId!;

      // Spy on routed channel frames to observe inner 0x31 ENCODED frames carried inside HOST_ROUTE_OPCODE
      const routedEncodedInbound: number[] = [];
      const baseFactory = createHostChannelTransport(
        originClient,
        targetServerId,
        "routed-compression-scope",
        null,
      );
      const routedClient = new DaemonClient({
        url: "ws://routed-host/ws",
        clientId: "routed-web-codec-client",
        frameCodecs: [webCodec!],
        transportFactory: (url) => {
          const transport = baseFactory(url);
          const origOnMessage = transport.onMessage.bind(transport);
          transport.onMessage = (handler) =>
            origOnMessage((data) => {
              if (
                data instanceof Uint8Array &&
                data.byteLength >= 4 &&
                data[0] === 0x31 &&
                (data[3]! & 0x04) !== 0
              ) {
                routedEncodedInbound.push(data.byteLength);
              }
              handler(data);
            });
          return transport;
        },
        reconnect: { enabled: false },
      });
      clients.push(routedClient);
      await routedClient.connect();

      // Verify both timeline fetch and binary file read succeed over compressed routed frames
      const timeline = await routedClient.fetchAgentTimeline(targetAgent.id, {
        projection: "canonical",
      });
      expect(
        timeline.entries.some(
          (row) => row.item.type === "assistant_message" && row.item.text === largeText,
        ),
      ).toBe(true);

      const file = await routedClient.readFile(targetDaemon.workDir, "routed-sample.ts");
      expect(new TextDecoder().decode(file.bytes)).toBe(largeText);

      // Confirm real inner 0x31 ENCODED frames traversed the routed host channel and saved > 65%
      expect(routedEncodedInbound.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...routedEncodedInbound)).toBeLessThan(largeText.length * 0.35);
      // The loopback origin socket carries those frames as they are, compressed once end to end.
      expect(originWire.stats.inboundFrames.some(isEncodedFrame)).toBe(false);
      expect(originWire.stats.outboundFrames.some(isEncodedFrame)).toBe(false);

      // Verify createPaseoApi(originClient).hosts.client(serverId) inherits origin's frameCodecs
      const sdkEncodedInbound: number[] = [];
      const unsubHostFrames = originClient.subscribeHostFrames(({ payload }) => {
        if (payload.byteLength >= 4 && payload[0] === 0x31 && (payload[3]! & 0x04) !== 0) {
          sdkEncodedInbound.push(payload.byteLength);
        }
      });
      const originApi = createPaseoApi(originClient);
      try {
        const sdkRouted = await originApi.hosts.client(targetServerId);
        const sdkTimeline = await sdkRouted.agents
          .ref(targetAgent.id)
          .timeline.refetch({ projection: "canonical" });
        expect(
          sdkTimeline.entries.some(
            (row) => row.item.type === "assistant_message" && row.item.text === largeText,
          ),
        ).toBe(true);
        expect(sdkEncodedInbound.length).toBeGreaterThanOrEqual(1);
        expect(Math.max(...sdkEncodedInbound)).toBeLessThan(largeText.length * 0.35);
      } finally {
        unsubHostFrames();
        await originApi.dispose();
      }
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await targetDaemon?.close();
      await originDaemon?.close();
    }
  }, 60_000);
});
