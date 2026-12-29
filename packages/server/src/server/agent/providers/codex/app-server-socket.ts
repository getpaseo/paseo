import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { WebSocket } from "ws";

export type AppServerConnection = ChildProcessWithoutNullStreams | AppServerSocket;

// A Unix socket path is passed to net.connect verbatim. Putting it in a ws+unix:// URL would
// percent-encode spaces and non-ASCII characters, and ws would then look up the encoded path.
export function localEndpoint(value: string): { url: string; socketPath?: string } {
  if (value.startsWith("unix:///") && value.length > 8 && !value.includes("\0")) {
    return { url: "ws://localhost/", socketPath: value.slice("unix://".length) };
  }
  if (/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}\/?$/.test(value)) {
    return { url: new URL(value.replace("localhost", "127.0.0.1")).href };
  }
  throw new Error(
    "PASEO_CODEX_APP_SERVER_URL requires unix:///absolute/path or loopback ws://host:port",
  );
}

// The RPC client writes one complete JSON line per write. Hold the first
// write until the handshake completes; Writable orders subsequent writes.
export class AppServerSocket extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  private readonly socket: WebSocket;

  constructor(endpoint: string) {
    super();
    const { url, socketPath } = localEndpoint(endpoint);
    const socket = (this.socket = new WebSocket(url, {
      handshakeTimeout: 5000,
      perMessageDeflate: false,
      createConnection: socketPath === undefined ? undefined : () => connect(socketPath),
    }));
    this.stdin = new Writable({
      write(chunk, _, done) {
        const send = () => socket.send(chunk.toString().trimEnd(), done);
        if (socket.readyState === WebSocket.CONNECTING) socket.once("open", send);
        else send();
      },
    });
    socket.on("message", (data) => {
      try {
        this.stdout.write(JSON.stringify(JSON.parse(data.toString())) + "\n");
      } catch {
        socket.close(1007, "Invalid JSON");
      }
    });
    socket.on("error", (error) => this.emit("error", error));
    socket.on("close", () => {
      this.stdin.destroy();
      this.stdout.end();
      this.stderr.end();
      this.emit("close", null, null);
    });
  }

  disconnect(): void {
    this.socket.terminate();
  }
}
