import { createServer } from "node:http";
import { Server as WebSocketServer } from "ws";
import { expect, test } from "vitest";
import { runNativeFixture } from "./native-fixture";

const binary = process.env.PASEO_GPUI_TEST_BINARY;

function createPeer() {
  const server = createServer();
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (request.url === "/reject") {
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (websocket) => {
      websocket.on("message", (message) => {
        websocket.send(message.toString());
        if (request.url === "/remote-close") websocket.close(1000, "server done");
      });
    });
  });
  return { server, sockets };
}

test.skipIf(!binary)(
  "native WebSocket retries and peer closes release their resources",
  async () => {
    const { server, sockets } = createPeer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server address");
    try {
      const output = await runNativeFixture(binary!, {
        fixture: "websocket-regression.fixture.js",
        name: "websocket",
        globals: { __webSocketRegressionUrl: `ws://127.0.0.1:${address.port}` },
        completeMarker: "WEBSOCKET_REGRESSION_COMPLETE",
        failMarker: "WEBSOCKET_REGRESSION_FAIL",
        timeoutMs: 60_000,
        // Match Finder's descriptor limit even when the test shell has raised it.
        descriptorLimit: 256,
      });
      expect(output).toContain("WEBSOCKET_REGRESSION_PASS reject");
      expect(output).toContain("WEBSOCKET_REGRESSION_PASS remote-close");
      expect(output).toContain("WEBSOCKET_REGRESSION_PASS local-close");
    } finally {
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      server.close();
    }
  },
  180_000,
);
