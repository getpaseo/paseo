import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createHostChannelTransport } from "@getpaseo/client/node";
import { ConnectionOfferSchema } from "@getpaseo/protocol/connection-offer";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { FRAME_CODEC_DEFLATE_RAW, type FrameCodec } from "@getpaseo/protocol/frame-transport";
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

const nodeMajor = Number((process.versions.node ?? "0").split(".")[0] ?? "0");
const shouldRunRelayE2e = process.env.FORCE_RELAY_E2E === "1" || nodeMajor < 25;

describe("FrameTransport deflate-raw E2E", () => {
  test("negotiates deflate-raw with Node and Web codecs, leaves hello/server_info/small frames uncompressed, and interoperates with legacy clients", async () => {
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
        return setup.createAgent({ provider: "claude", cwd: daemon.staticDir });
      })();

      // Populate agent timeline with real unique Paseo source code
      const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
      const sourceText = await readFile(
        path.resolve(serverRoot, "src/server/websocket-server.ts"),
        "utf8",
      );
      const slice = sourceText.slice(0, 60_000);
      await daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: slice,
      });

      const runWith = async (label: string, frameCodecs?: readonly FrameCodec[]) => {
        const metered = createMeteredWebSocketFactory();
        const client = new DaemonClient({
          url: `ws://127.0.0.1:${daemon.port}/ws`,
          clientId: `e2e-${label}`,
          webSocketFactory: metered.webSocketFactory,
          ...(frameCodecs ? { frameCodecs } : {}),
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
        const usedCompressedFrame = metered.stats.inboundFrames.some(
          (f) => f.isBinary && f.opcode === 0x31 && f.flags === 0x07,
        );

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
        const compressedRandomUpload = metered.stats.outboundFrames.some(
          (f) => f.isBinary && f.opcode === 0x31 && ((f.flags ?? 0) & 0x04) !== 0,
        );

        return { timelineInboundBytes, usedCompressedFrame, compressedRandomUpload };
      };

      const legacy = await runWith("legacy", undefined);
      const nodeRes = await runWith("node", [createNodeDeflateRawCodec()]);
      const webRes = await runWith("web", [webCodec!]);

      expect(legacy.usedCompressedFrame).toBe(false);
      expect(nodeRes.usedCompressedFrame).toBe(true);
      expect(webRes.usedCompressedFrame).toBe(true);

      // Both Node and Web codecs must cut real wire bytes by > 65%
      expect(nodeRes.timelineInboundBytes).toBeLessThan(legacy.timelineInboundBytes * 0.35);
      expect(webRes.timelineInboundBytes).toBeLessThan(legacy.timelineInboundBytes * 0.35);

      // Random upload must NOT be sent with ENCODED flag
      expect(nodeRes.compressedRandomUpload).toBe(false);
      expect(webRes.compressedRandomUpload).toBe(false);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await daemon.close();
    }
  }, 60_000);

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
    const sendBombAfterHello = (ws: WebSocket) => {
      ws.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "malicious-srv",
              hostname: "malicious",
              version: "0.19.1",
              features: {
                binaryChunkingV1: true,
                frameCodecs: [FRAME_CODEC_DEFLATE_RAW],
              },
            },
          },
        }),
      );
      // Send 110 MiB zero-filled zip bomb (~110 KB on wire)
      const bomb = deflateRawSync(Buffer.alloc(110 * 1024 * 1024), { level: 9 });
      const wire = new Uint8Array(4 + bomb.byteLength);
      wire.set([0x31, 1, 0, 0x07]);
      wire.set(bomb, 4);
      ws.send(wire);
    };
    const handleConnection = (ws: WebSocket) => {
      ws.on("close", (code) => closeCodes.push(code));
      ws.once("message", () => sendBombAfterHello(ws));
    };
    wss.on("connection", handleConnection);

    const webCodec = createWebDeflateRawCodec();
    expect(webCodec).not.toBeNull();
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${address.port}`,
      clientId: "victim-client",
      frameCodecs: [webCodec!],
      reconnect: { enabled: false },
    });
    try {
      await client.connect();
      await expect.poll(() => closeCodes[0], { timeout: 10_000 }).toBe(4003);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  }, 30_000);

  (shouldRunRelayE2e ? test : test.skip)(
    "measures real wire bytes and latency over local E2EE relay (ProtectedChannel Noise_NK) on real Paseo workloads",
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

        const tsFiles = [
          "packages/protocol/src/frame-transport.ts",
          "packages/protocol/src/client-capabilities.ts",
          "packages/relay/src/secure-channel.ts",
          "packages/relay/src/protected-records.ts",
          "packages/client/src/daemon-client-websocket-transport.ts",
          "packages/client/src/daemon-client-relay-e2ee-transport.ts",
          "packages/server/src/server/websocket/encrypted-relay-socket.ts",
          "packages/server/src/server/websocket/physical-socket.ts",
        ];
        const tsContents = await Promise.all(
          tsFiles.map((f) => readFile(path.resolve(repoRoot, f), "utf8")),
        );
        const syntheticDiffChunks: string[] = [];
        for (let i = 0; i < tsFiles.length; i++) {
          const lines = tsContents[i]!.split("\n");
          syntheticDiffChunks.push(
            `diff --git a/${tsFiles[i]} b/${tsFiles[i]}\n--- a/${tsFiles[i]}\n+++ b/${tsFiles[i]}\n@@ -1,${lines.length} +1,${lines.length} @@\n`,
          );
          for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
            let prefix = " ";
            if (lineIndex % 7 === 0) prefix = "+";
            else if (lineIndex % 11 === 0) prefix = "-";
            syntheticDiffChunks.push(`${prefix}${lines[lineIndex]}\n`);
          }
        }
        const gitDiffText = syntheticDiffChunks.join("").repeat(4).slice(0, 220_000);
        const largeFileContent = await readFile(
          path.resolve(repoRoot, "packages/client/src/daemon-client-core.ts"),
          "utf8",
        );
        await writeFile(
          path.join(daemon.staticDir, "daemon-client-core.ts"),
          largeFileContent,
          "utf8",
        );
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
          cwd: daemon.staticDir,
        });
        let expectedTimelineChars = 0;
        for (let i = 0; i < tsContents.length; i++) {
          const text = `// File: ${tsFiles[i]}\n${tsContents[i]}`;
          expectedTimelineChars += text.length;
          await daemon.daemon.agentManager.appendTimelineItem(timelineAgent.id, {
            type: i % 2 === 0 ? "user_message" : "assistant_message",
            text,
          });
        }
        const diffAgent = await seedClient.createAgent({
          provider: "claude",
          cwd: daemon.staticDir,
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
              await measure("Timeline sync (8 real TS files)", async () => {
                const res = await client.fetchAgentTimeline(timelineAgent.id, {
                  projection: "canonical",
                });
                expect(sumTimelineChars(res.entries)).toBeGreaterThanOrEqual(expectedTimelineChars);
              }),
            );
            rows.push(
              await measure("Real git diff (220 KB in timeline)", async () => {
                const res = await client.fetchAgentTimeline(diffAgent.id, {
                  projection: "canonical",
                });
                expect(hasAssistantTextOfLength(res.entries, gitDiffText.length)).toBe(true);
              }),
            );
            rows.push(
              await measure("File read (311 KB TS file via binary stream)", async () => {
                const res = await client.readFile(daemon.staticDir, "daemon-client-core.ts");
                expect(res.bytes.byteLength).toBe(Buffer.byteLength(largeFileContent, "utf8"));
              }),
            );
            rows.push(
              await measure("Base64 PNG in JSON prompt (150 KB raw)", async () => {
                await client.sendMessage(timelineAgent.id, "Inspect screenshot", {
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

        // Assert >70% wire reduction on timeline, diff, and file read; >35% on base64 PNG; ~0% delta on random binary and pings
        expect(nodeRes[0]!.bytes).toBeLessThan(baseline[0]!.bytes * 0.3);
        expect(nodeRes[1]!.bytes).toBeLessThan(baseline[1]!.bytes * 0.25);
        expect(nodeRes[2]!.bytes).toBeLessThan(baseline[2]!.bytes * 0.25);
        expect(nodeRes[3]!.bytes).toBeLessThan(baseline[3]!.bytes * 0.65);
        expect(webRes[0]!.bytes).toBeLessThan(baseline[0]!.bytes * 0.3);
        expect(webRes[1]!.bytes).toBeLessThan(baseline[1]!.bytes * 0.25);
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
        cwd: targetDaemon.staticDir,
      });
      const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
      const largeText = (
        await readFile(path.resolve(serverRoot, "src/server/websocket-server.ts"), "utf8")
      ).slice(0, 48_000);
      await targetDaemon.daemon.agentManager.appendTimelineItem(targetAgent.id, {
        type: "assistant_message",
        text: largeText,
      });
      await writeFile(path.join(targetDaemon.staticDir, "routed-sample.ts"), largeText, "utf8");

      // Register target daemon on origin daemon and wait for the host link to come online
      const originClient = new DaemonClient({
        url: `ws://127.0.0.1:${originDaemon.port}/ws`,
        clientId: "routed-origin-client",
        frameCodecs: [webCodec!],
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

      const file = await routedClient.readFile(targetDaemon.staticDir, "routed-sample.ts");
      expect(new TextDecoder().decode(file.bytes)).toBe(largeText);

      // Confirm real inner 0x31 ENCODED frames traversed the routed host channel and saved > 65%
      expect(routedEncodedInbound.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...routedEncodedInbound)).toBeLessThan(largeText.length * 0.35);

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
