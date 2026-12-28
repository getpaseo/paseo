import { randomUUID } from "node:crypto";
import { open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { PRIVATE_FILE_MODE } from "../../../../private-files.js";

const POLL_MS = 25;
const KEPT_OUTPUT_CHARS = 8192;

/** An OpenCode server that this or an earlier daemon started, and how to reach it. */
export const OwnedServerSchema = z.object({
  pid: z.number().int().positive(),
  birth: z.string().min(1),
  url: z.string().url(),
  password: z.string().min(1),
});
export type OwnedServer = z.infer<typeof OwnedServerSchema>;

/**
 * What a server prints. It goes to a file, because a pipe would break when the daemon ends and
 * take the server with it. The file has no name once the server holds it.
 */
export class ServerOutput {
  private text = "";
  private position = 0;

  private constructor(
    private readonly handle: FileHandle,
    private readonly file: string,
  ) {}

  static async create(): Promise<ServerOutput> {
    const file = path.join(tmpdir(), `paseo-opencode-${randomUUID()}.log`);
    return new ServerOutput(await open(file, "ax+", PRIVATE_FILE_MODE), file);
  }

  get fd(): number {
    return this.handle.fd;
  }

  /** Call once the server was spawned. */
  async unlink(): Promise<void> {
    await rm(this.file, { force: true });
  }

  /** The address the server reports, once it accepts connections. */
  async listeningUrl(options: { failure: () => Error | null; deadline: number }): Promise<string> {
    for (;;) {
      const failure = options.failure();
      await this.read();
      const match = this.text.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)(?:\r?\n)/);
      if (match) return match[1];
      if (failure) throw failure;
      if (Date.now() > options.deadline) throw new Error("OpenCode v2 server startup timed out");
      await delay(POLL_MS);
    }
  }

  async close(): Promise<void> {
    await this.handle.close();
  }

  private async read(): Promise<void> {
    const buffer = Buffer.alloc(KEPT_OUTPUT_CHARS);
    for (;;) {
      const { bytesRead } = await this.handle.read(buffer, 0, buffer.length, this.position);
      if (bytesRead === 0) return;
      this.position += bytesRead;
      this.text = (this.text + buffer.toString("utf8", 0, bytesRead)).slice(-KEPT_OUTPUT_CHARS);
    }
  }
}
