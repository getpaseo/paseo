import { randomUUID } from "node:crypto";
import type {
  OpenProviderProcess,
  ProviderProcess,
  ProviderProcessMessage,
} from "@getpaseo/plugin/server/provider";
import type { PluginProcessMessage, PluginProcessRequest } from "./plugin-process-protocol.js";

type FromPlugin = Extract<PluginProcessMessage, { type: `provider.process.${string}` }>;
type ToPlugin = Extract<PluginProcessRequest, { type: `provider.process.${string}` }>;

export function isProviderProcessMessage(message: PluginProcessMessage): message is FromPlugin {
  return message.type.startsWith("provider.process.");
}

export function isProviderProcessRequest(message: PluginProcessRequest): message is ToPlugin {
  return message.type.startsWith("provider.process.");
}

// The development plugin process strips types without compiling, so these classes declare their
// fields instead of using parameter properties.

/** The plugin's end: hands its providers processes that run in the daemon. */
export class TunneledProviderProcesses {
  private readonly processes = new Map<
    string,
    { receive(message: ProviderProcessMessage): void; exit(reason: string): void }
  >();

  private readonly send: (message: FromPlugin) => void;

  constructor(send: (message: FromPlugin) => void) {
    this.send = send;
  }

  opener(connectionId: string): OpenProviderProcess {
    return (request) => {
      const processId = randomUUID();
      let output: ReadableStreamDefaultController<ProviderProcessMessage> | null = null;
      const readable = new ReadableStream<ProviderProcessMessage>({
        start(controller) {
          output = controller;
        },
        cancel() {
          output = null;
        },
      });
      const exited = new Promise<string>((resolve) => {
        this.processes.set(processId, {
          receive: (message) => output?.enqueue(message),
          exit: (reason) => {
            output?.close();
            output = null;
            resolve(reason);
          },
        });
      });
      const end = async () => {
        this.send({ type: "provider.process.close", connectionId, processId });
        await exited;
      };
      this.send({ type: "provider.process.open", connectionId, processId, request });
      return {
        readable,
        writable: new WritableStream<ProviderProcessMessage>({
          write: (message) =>
            this.send({ type: "provider.process.message", connectionId, processId, message }),
          close: end,
          abort: end,
        }),
        exited,
      };
    };
  }

  handle(message: ToPlugin): void {
    const process = this.processes.get(message.processId);
    if (message.type === "provider.process.message") {
      process?.receive(message.message);
      return;
    }
    this.processes.delete(message.processId);
    process?.exit(message.reason);
  }
}

/** The daemon's end: runs the processes that one provider connection asks for. */
export class ServedProviderProcesses {
  private readonly inputs = new Map<string, WritableStreamDefaultWriter<ProviderProcessMessage>>();
  private readonly connectionId: string;
  private readonly open: OpenProviderProcess;
  private readonly send: (message: ToPlugin) => Promise<void>;

  constructor(
    connectionId: string,
    open: OpenProviderProcess,
    send: (message: ToPlugin) => Promise<void>,
  ) {
    this.connectionId = connectionId;
    this.open = open;
    this.send = send;
  }

  handle(message: FromPlugin): void {
    if (message.type === "provider.process.open") {
      void this.serve(message.processId, () => this.open(message.request));
      return;
    }
    const input = this.inputs.get(message.processId);
    if (message.type === "provider.process.message") void input?.write(message.message).catch(noop);
    else void input?.close().catch(noop);
  }

  /** Ends every process, because the plugin they worked for is gone. */
  end(): void {
    for (const input of this.inputs.values()) void input.abort().catch(noop);
  }

  private async serve(processId: string, open: () => ProviderProcess): Promise<void> {
    const { connectionId } = this;
    const reason = await this.run(processId, open).catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );
    this.inputs.delete(processId);
    await this.send({ type: "provider.process.exited", connectionId, processId, reason }).catch(
      noop,
    );
  }

  private async run(processId: string, open: () => ProviderProcess): Promise<string> {
    const { connectionId } = this;
    const process = open();
    this.inputs.set(processId, process.writable.getWriter());
    const output = process.readable.getReader();
    for (;;) {
      const { done, value } = await output.read();
      if (done) return process.exited;
      await this.send({
        type: "provider.process.message",
        connectionId,
        processId,
        message: value,
      });
    }
  }
}

const noop = () => undefined;
