import { z } from "zod";
import { fromBase64, toBase64 } from "./base64";

/*
 * TCP sockets from the PaseoTcpSocket native module, as the byte streams the SSH client reads
 * and writes. The module carries bytes as base64 both ways. A socket only starts reading once
 * `resume` is called, after its stream exists, so a server that speaks first loses nothing.
 */

export interface TcpSocketModule {
  /** Resolves with the socket's ID once it is connected. */
  connect(host: string, port: number, timeoutMs: number): Promise<string>;
  resume(id: string): void;
  write(id: string, base64: string): void;
  close(id: string): void;
  addListener(
    eventName: "data" | "closed",
    listener: (event: unknown) => void,
  ): {
    remove(): void;
  };
}

export interface TcpByteSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}

export type TcpConnector = (host: string, port: number) => Promise<TcpByteSocket>;

/** The connection failed or broke, with the platform's description of why. */
export class TcpSocketError extends Error {
  override name = "TcpSocketError";
}

const CONNECT_TIMEOUT_MS = 10_000;

const DataEventSchema = z.object({ id: z.string(), data: z.string() });
// Swift's bridge may drop a nil value instead of sending null; both mean an orderly close.
const ClosedEventSchema = z.object({ id: z.string(), error: z.string().nullish() });

export function createTcpConnector(module: TcpSocketModule): TcpConnector {
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  let listening = false;

  function listen(): void {
    if (listening) return;
    listening = true;
    module.addListener("data", (event) => {
      const { id, data } = DataEventSchema.parse(event);
      streams.get(id)?.enqueue(fromBase64(data));
    });
    module.addListener("closed", (event) => {
      const { id, error } = ClosedEventSchema.parse(event);
      const stream = streams.get(id);
      if (!stream) return;
      streams.delete(id);
      if (error === null || error === undefined) stream.close();
      else stream.error(new TcpSocketError(error));
    });
  }

  return async (host, port) => {
    listen();
    let id: string;
    try {
      id = await module.connect(host, port, CONNECT_TIMEOUT_MS);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new TcpSocketError(`Cannot connect to ${host} port ${port}: ${reason}`, {
        cause: error,
      });
    }
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        streams.set(id, controller);
      },
      cancel() {
        streams.delete(id);
        module.close(id);
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        module.write(id, toBase64(chunk));
      },
      close() {
        module.close(id);
      },
      abort() {
        module.close(id);
      },
    });
    module.resume(id);
    return {
      readable,
      writable,
      close: async () => {
        module.close(id);
      },
    };
  };
}
