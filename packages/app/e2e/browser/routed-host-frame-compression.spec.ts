import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { expect, type Page } from "@playwright/test";
import {
  decodeHostRouteFrame,
  HOST_ROUTE_OPCODE,
} from "@getpaseo/protocol/binary-frames/host-route";
import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  expectExplorerEntryVisible,
  expectFileTabOpen,
  openFileExplorer,
  openFileFromExplorer,
} from "../support/helpers/file-explorer";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { waitForTabBar } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";

interface HostAdminClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  addHost(input: { connection: string; label?: string }): Promise<{ registrationId: string }>;
  listHosts(): Promise<{
    hosts: Array<{ registrationId: string; status: string; serverId?: string | null }>;
  }>;
  removeHost(registrationId: string): Promise<void>;
}

interface BrowserCompressionTraffic {
  connectedPorts: Set<string>;
  advertisedCodecs: string[][];
  outerEncodedFrames: number[];
  routedEncodedFrames: number[];
}

function observeBrowserCompressionTraffic(page: Page): BrowserCompressionTraffic {
  const traffic: BrowserCompressionTraffic = {
    connectedPorts: new Set(),
    advertisedCodecs: [],
    outerEncodedFrames: [],
    routedEncodedFrames: [],
  };

  page.on("websocket", (socket) => {
    const port = new URL(socket.url()).port;
    traffic.connectedPorts.add(port);

    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string") return;
      try {
        const parsed = JSON.parse(payload) as {
          type?: string;
          capabilities?: { frame_codecs?: unknown };
        };
        if (parsed.type === "hello" && Array.isArray(parsed.capabilities?.frame_codecs)) {
          traffic.advertisedCodecs.push(parsed.capabilities.frame_codecs as string[]);
        }
      } catch {
        // non-JSON text frame
      }
    });

    socket.on("framereceived", ({ payload }) => {
      if (!(payload instanceof Buffer) || payload.byteLength < 4) return;
      const inspectRouted = (buf: Uint8Array) => {
        if (buf.byteLength < 4 || buf[0] !== HOST_ROUTE_OPCODE) return;
        const routed = decodeHostRouteFrame(buf);
        if (
          routed &&
          routed.payload instanceof Uint8Array &&
          routed.payload.byteLength >= 4 &&
          routed.payload[0] === 0x31 &&
          (routed.payload[3]! & 0x04) !== 0
        ) {
          traffic.routedEncodedFrames.push(routed.payload.byteLength);
        }
      };

      if (payload[0] === 0x31 && (payload[3]! & 0x04) !== 0) {
        traffic.outerEncodedFrames.push(payload.byteLength);
        if ((payload[3]! & 0x03) === 0x03 && payload[2] === 1) {
          try {
            inspectRouted(inflateRawSync(payload.subarray(4)));
          } catch {
            // ignore non-single-frame or partial
          }
        }
        return;
      }
      inspectRouted(payload);
    });
  });

  return traffic;
}

function hasAdvertisedCodec(traffic: BrowserCompressionTraffic, codecId: string): boolean {
  for (const codecs of traffic.advertisedCodecs) {
    if (codecs.includes(codecId)) return true;
  }
  return false;
}

async function waitForAdvertisedCodec(
  traffic: BrowserCompressionTraffic,
  codecId: string,
): Promise<void> {
  await expect.poll(() => hasAdvertisedCodec(traffic, codecId), { timeout: 20_000 }).toBe(true);
}

async function waitForHostOnline(client: HostAdminClient, registrationId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const { hosts } = await client.listHosts();
        for (const row of hosts) {
          if (row.registrationId === registrationId) return row.status;
        }
        return undefined;
      },
      { timeout: 30_000 },
    )
    .toBe("online");
}

const PROTOCOL_DIST_DIR = path.resolve(__dirname, "../../../protocol/dist");
const SERVED_PROTOCOL_FILES = new Set([
  "web-frame-codec.js",
  "frame-transport.js",
  "websocket-message-limit.js",
]);

async function verifyProductionWebCodecInChromium(page: Page, bombB64: string, validText: string) {
  const origin = "https://paseo-codec-test.local";
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/index.html") {
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<!doctype html><html><body></body></html>",
      });
      return;
    }
    const name = path.basename(url.pathname);
    if (SERVED_PROTOCOL_FILES.has(name)) {
      const source = await readFile(path.join(PROTOCOL_DIST_DIR, name), "utf8");
      await route.fulfill({
        status: 200,
        contentType: "application/javascript; charset=utf-8",
        body: source,
      });
      return;
    }
    await route.abort();
  });

  try {
    await page.goto(`${origin}/index.html`);
    return await page.evaluate(
      async ({ encodedBombB64, sampleText, codecModuleUrl }) => {
        const mod = (await import(codecModuleUrl)) as {
          createWebDeflateRawCodec: (options?: {
            DecompressionStream?: new (
              format: "deflate-raw",
            ) => TransformStream<Uint8Array, Uint8Array>;
          }) => {
            encode(input: Uint8Array): Promise<Uint8Array>;
            decode(input: Uint8Array, maxOutputBytes: number): Promise<Uint8Array>;
          } | null;
        };

        const NativeDecompressionStream = window.DecompressionStream;
        let maxSingleWriteBytes = 0;
        let inputBytesWritten = 0;
        let outputBytesProduced = 0;

        class MeasuringDecompressionStream {
          readonly readable: ReadableStream<Uint8Array>;
          readonly writable: WritableStream<Uint8Array>;
          constructor(format: "deflate-raw") {
            const inner = new NativeDecompressionStream(format);
            const innerWriter = inner.writable.getWriter();
            const innerReader = inner.readable.getReader();
            this.writable = new WritableStream<Uint8Array>({
              write(chunk) {
                inputBytesWritten += chunk.byteLength;
                if (chunk.byteLength > maxSingleWriteBytes) {
                  maxSingleWriteBytes = chunk.byteLength;
                }
                const bytes = new Uint8Array(chunk.byteLength);
                bytes.set(chunk);
                return innerWriter.write(bytes);
              },
              close: () => innerWriter.close(),
              abort: (reason) => innerWriter.abort(reason),
            });
            this.readable = new ReadableStream<Uint8Array>({
              async pull(controller) {
                const { value, done } = await innerReader.read();
                if (done) {
                  controller.close();
                  return;
                }
                outputBytesProduced += value.byteLength;
                controller.enqueue(value);
              },
              cancel(reason) {
                return innerReader.cancel(reason);
              },
            });
          }
        }

        // Exact-limit round-trip using production createWebDeflateRawCodec directly.
        const rawCodec = mod.createWebDeflateRawCodec();
        if (!rawCodec) throw new Error("createWebDeflateRawCodec returned null in Chromium");
        const encodedSample = await rawCodec.encode(new TextEncoder().encode(sampleText));
        const sampleByteLength = new TextEncoder().encode(sampleText).byteLength;
        const decodedExact = await rawCodec.decode(encodedSample, sampleByteLength);
        const exactMatch = new TextDecoder().decode(decodedExact) === sampleText;
        let rejectedBelowLimit = false;
        try {
          await rawCodec.decode(encodedSample, sampleByteLength - 1);
        } catch (err) {
          rejectedBelowLimit = /exceeded limit/.test(String(err));
        }

        // Bomb test using production createWebDeflateRawCodec with injected native stream spy.
        const bin = atob(encodedBombB64);
        const bombInput = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bombInput[i] = bin.charCodeAt(i);

        const measuredCodec = mod.createWebDeflateRawCodec({
          DecompressionStream: MeasuringDecompressionStream,
        });
        if (!measuredCodec) throw new Error("measured createWebDeflateRawCodec returned null");
        // Reset counters after constructor's format support probe.
        maxSingleWriteBytes = 0;
        inputBytesWritten = 0;
        outputBytesProduced = 0;

        let bombRejected = false;
        let bombError = "";
        try {
          await measuredCodec.decode(bombInput, 64 * 1024);
        } catch (err) {
          bombError = String(err);
          bombRejected = /exceeded limit/.test(bombError);
        }

        return {
          exactMatch,
          rejectedBelowLimit,
          bombRejected,
          bombError,
          maxSingleWriteBytes,
          inputBytesWritten,
          totalInputBytes: bombInput.byteLength,
          outputBytesProduced,
        };
      },
      { encodedBombB64: bombB64, sampleText: validText, codecModuleUrl: "/web-frame-codec.js" },
    );
  } finally {
    await page.unroute(`${origin}/**`);
  }
}

test.describe("Routed host frame compression in browser", () => {
  test.describe.configure({ timeout: 240_000 });

  test("decodes compressed routed file reads via browser Web Streams without connecting directly to the secondary daemon", async ({
    page,
  }) => {
    const primaryPort = String(getE2EDaemonPort());
    const secondaryServerId = `srv_rcomp_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    let secondaryDaemon: Awaited<ReturnType<typeof startIsolatedHostDaemon>> | undefined;
    let primaryClient: HostAdminClient | undefined;
    let registrationId: string | null = null;
    let secondaryWorkspace: Awaited<ReturnType<typeof seedWorkspace>> | null = null;

    const fileName = "routed-compression.ts";
    const startMarker = `ROUTED_BROWSER_DEFLATE_START_${randomUUID().slice(0, 8)}`;
    const endMarker = `ROUTED_BROWSER_DEFLATE_END_${randomUUID().slice(0, 8)}`;
    const largeFileContent =
      `// ${startMarker}\n` +
      Array.from(
        { length: 450 },
        (_, i) => `export const routedLine${i} = "Paseo routed browser deflate-raw line ${i}";`,
      ).join("\n") +
      `\n// ${endMarker}\n`;

    try {
      secondaryDaemon = await startIsolatedHostDaemon(secondaryServerId);
      primaryClient = await connectDaemonClient<HostAdminClient>({
        clientIdPrefix: "routed-compression-admin",
      });
      secondaryWorkspace = await seedWorkspace({
        repoPrefix: "routed-compression-",
        port: secondaryDaemon.port,
      });
      await writeFile(path.join(secondaryWorkspace.repoPath, fileName), largeFileContent, "utf8");

      // Register secondary on primary so the browser discovers it solely as a routed host.
      const registration = await primaryClient.addHost({
        connection: `127.0.0.1:${secondaryDaemon.port}`,
        label: "Routed Compression Host",
      });
      registrationId = registration.registrationId;
      await waitForHostOnline(primaryClient, registrationId);

      const traffic = observeBrowserCompressionTraffic(page);

      await test.step("open the routed host workspace through the primary daemon", async () => {
        await gotoAppShell(page);
        await waitForAdvertisedCodec(traffic, "deflate-raw");

        const routedProjectGroup = page.getByRole("group", {
          name: path.basename(secondaryWorkspace!.repoPath),
        });
        await expect(routedProjectGroup).toBeVisible({ timeout: 30_000 });
        await routedProjectGroup.getByRole("button", { name: "main" }).click();
        await waitForTabBar(page);
      });

      await test.step("open the 32 KB file from the routed host and verify compressed delivery", async () => {
        await openFileExplorer(page);
        await expectExplorerEntryVisible(page, fileName);
        await openFileFromExplorer(page, fileName);
        await expectFileTabOpen(page, fileName);

        // Verify the browser decoded the compressed routed file cleanly.
        await expect(page.getByText(startMarker).first()).toBeVisible({ timeout: 30_000 });

        // Browser must only have opened sockets to the primary daemon (never directly to secondary).
        expect(traffic.connectedPorts.has(primaryPort)).toBe(true);
        expect(traffic.connectedPorts.has(String(secondaryDaemon!.port))).toBe(false);

        // Real deflate-raw 0x31 ENCODED frames crossed the routed host channel.
        expect(traffic.routedEncodedFrames.length).toBeGreaterThan(0);
        expect(Math.max(...traffic.routedEncodedFrames)).toBeLessThan(
          largeFileContent.length * 0.35,
        );
      });
    } finally {
      if (registrationId && primaryClient) {
        await primaryClient.removeHost(registrationId).catch(() => undefined);
      }
      await primaryClient?.close().catch(() => undefined);
      await secondaryWorkspace?.cleanup();
      await secondaryDaemon?.close();
    }
  });

  test("bounds Chromium decompression allocation using the production web frame codec", async ({
    page,
  }) => {
    const bombB64 = deflateRawSync(Buffer.alloc(20 * 1024 * 1024), { level: 9 }).toString("base64");
    const sampleText = "Paseo Chromium deflate-raw boundary check 🚀 ".repeat(200);
    const result = await verifyProductionWebCodecInChromium(page, bombB64, sampleText);

    expect(result.exactMatch).toBe(true);
    expect(result.rejectedBelowLimit).toBe(true);
    expect(result.bombRejected).toBe(true);
    expect(result.maxSingleWriteBytes).toBeGreaterThan(0);
    expect(result.maxSingleWriteBytes).toBeLessThanOrEqual(1024);
    expect(result.inputBytesWritten).toBeLessThan(result.totalInputBytes);
    expect(result.outputBytesProduced).toBeLessThan(4 * 1024 * 1024);
  });
});
