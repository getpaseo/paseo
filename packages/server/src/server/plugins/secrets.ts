import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const SECRETS_FILE = "_secrets.json";
// COMPAT(pluginSecretsFileName): added 2026-09-16 on feat/plugin-host-infrastructure, remove after 2027-03-16.
const LEGACY_SECRETS_FILE = "secrets.json";
const SecretsFileSchema = z.record(z.string(), z.string());
const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

function assertKey(key: string): void {
  if (!KEY_PATTERN.test(key)) throw new Error(`Invalid plugin secret key: ${key}`);
}

export async function writePrivateFile(filePath: string, raw: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, raw, { mode: 0o600 });
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true });
  }
}

export class PluginSecretStore {
  private readonly directory: string;
  private readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();
  private migration: Promise<void> | null = null;

  constructor(directory: string) {
    this.directory = directory;
    this.file = path.join(directory, SECRETS_FILE);
  }

  async get(key: string): Promise<string | null> {
    assertKey(key);
    return (await this.read())[key] ?? null;
  }

  async has(key: string): Promise<boolean> {
    assertKey(key);
    return Object.hasOwn(await this.read(), key);
  }

  async keys(): Promise<string[]> {
    return Object.keys(await this.read()).sort();
  }

  async set(key: string, value: string): Promise<void> {
    assertKey(key);
    await this.mutate((entries) => ({ ...entries, [key]: value }));
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    await this.mutate(({ [key]: _removed, ...rest }) => rest);
  }

  private async read(): Promise<Record<string, string>> {
    await this.migrateLegacyFile();
    try {
      const parsed = SecretsFileSchema.safeParse(JSON.parse(await readFile(this.file, "utf8")));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }

  private mutate(
    apply: (entries: Record<string, string>) => Record<string, string>,
  ): Promise<void> {
    const next = this.queue.then(async () => {
      await writePrivateFile(this.file, JSON.stringify(apply(await this.read())));
      return undefined;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private migrateLegacyFile(): Promise<void> {
    this.migration ??= (async () => {
      try {
        await access(this.file);
        return;
      } catch {
        // Check legacy filename only when _secrets.json does not exist yet.
      }
      const legacy = path.join(this.directory, LEGACY_SECRETS_FILE);
      try {
        const parsed = SecretsFileSchema.safeParse(JSON.parse(await readFile(legacy, "utf8")));
        if (!parsed.success) return;
        await writePrivateFile(this.file, JSON.stringify(parsed.data));
        await rm(legacy, { force: true });
      } catch {
        // Ignore missing or unreadable legacy file.
      }
    })().catch((error: unknown) => {
      this.migration = null;
      throw error;
    });
    return this.migration;
  }
}
