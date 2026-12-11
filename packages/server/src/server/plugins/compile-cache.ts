import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { PluginIdSchema, PluginRequirementsSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writePrivateFileAtomicSync } from "../private-files.js";
import { resolveEntryPaths } from "./compiler-build.js";
import type { PluginManifest } from "./manifest.js";

const CACHE_VERSION = 1;
const AUX_FILENAMES = ["paseo-plugin.json", "tsconfig.json", "package.json"] as const;

const FileHashSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().min(1),
});

const AuxFileHashSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().min(1).nullable(),
});

const CachedPluginManifestSchema = z.object({
  id: PluginIdSchema,
  name: z.string().optional(),
  description: z.string().optional(),
  icon: z.string().optional(),
  media: z.array(z.string()).optional(),
  requirements: PluginRequirementsSchema.strict().optional(),
  build: z.array(z.array(z.string())).optional(),
});

const CompiledPluginCacheRecordSchema = z.object({
  version: z.literal(CACHE_VERSION),
  builtinId: z.string().nullable(),
  entryPaths: z.object({
    client: z.string().nullable(),
    server: z.string().nullable(),
  }),
  manifest: CachedPluginManifestSchema,
  auxFiles: z.array(AuxFileHashSchema),
  inputFiles: z.array(FileHashSchema),
  clientBundle: z.string().nullable(),
  serverBundle: z.string().nullable(),
});

type CompiledPluginCacheRecord = z.infer<typeof CompiledPluginCacheRecordSchema>;

export interface CachedPluginCompileResult {
  manifest: PluginManifest;
  clientBundle: string | null;
  serverBundle: string | null;
}

export interface WritablePluginCompileResult {
  manifest: PluginManifest;
  entryPaths: { client: string | null; server: string | null };
  clientBundle: string | null;
  serverBundle: string | null;
  inputFiles: string[];
}

function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function hashFileOrNull(filePath: string): Promise<string | null> {
  try {
    return sha256(await readFile(filePath));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function canonicalEntryPath(filePath: string | null): Promise<string | null> {
  if (!filePath) return null;
  return await realpath(filePath).catch(() => path.resolve(filePath));
}

function auxFilePaths(canonicalDirectory: string): string[] {
  return AUX_FILENAMES.map((filename) => path.join(canonicalDirectory, filename));
}

/** Persistent content-addressed cache of compiled plugin client/server bundles. */
export class PluginCompileCache {
  constructor(private readonly cacheDirectory: string) {}

  private cacheFilePath(canonicalDirectory: string): string {
    return path.join(this.cacheDirectory, `${sha256(canonicalDirectory)}.json`);
  }

  async read(
    directory: string,
    daemonVersion: string,
    builtinId?: string,
  ): Promise<CachedPluginCompileResult | null> {
    let record: CompiledPluginCacheRecord;
    try {
      const canonicalDirectory = await realpath(directory);
      const raw = await readFile(this.cacheFilePath(canonicalDirectory), "utf8");
      record = CompiledPluginCacheRecordSchema.parse(JSON.parse(raw));
      if (record.builtinId !== (builtinId ?? null)) return null;

      const currentEntries = await resolveEntryPaths(canonicalDirectory);
      const [currentClient, currentServer] = await Promise.all([
        canonicalEntryPath(currentEntries.client),
        canonicalEntryPath(currentEntries.server),
      ]);
      if (
        currentClient !== record.entryPaths.client ||
        currentServer !== record.entryPaths.server
      ) {
        return null;
      }

      const expectedAux = auxFilePaths(canonicalDirectory);
      if (
        record.auxFiles.length !== expectedAux.length ||
        record.auxFiles.some((entry, index) => entry.path !== expectedAux[index])
      ) {
        return null;
      }

      const [auxMatches, inputMatches] = await Promise.all([
        Promise.all(
          record.auxFiles.map(async (entry) => (await hashFileOrNull(entry.path)) === entry.sha256),
        ),
        Promise.all(
          record.inputFiles.map(async (entry) => {
            const digest = await hashFileOrNull(entry.path);
            return digest !== null && digest === entry.sha256;
          }),
        ),
      ]);
      if (auxMatches.some((ok) => !ok) || inputMatches.some((ok) => !ok)) {
        return null;
      }
    } catch {
      return null;
    }

    if (builtinId !== undefined && record.manifest.id !== builtinId) {
      throw new Error(`Built-in plugin ${builtinId} has manifest ID ${record.manifest.id}`);
    }
    assertPluginCompatibility({
      ...record.manifest,
      version: daemonVersion,
      runtime: "daemon",
    });
    return {
      manifest: record.manifest,
      clientBundle: record.clientBundle,
      serverBundle: record.serverBundle,
    };
  }

  async write(
    directory: string,
    builtinId: string | undefined,
    compiled: WritablePluginCompileResult,
  ): Promise<void> {
    try {
      const canonicalDirectory = await realpath(directory);
      const [clientEntry, serverEntry, auxFiles, rawInputs] = await Promise.all([
        canonicalEntryPath(compiled.entryPaths.client),
        canonicalEntryPath(compiled.entryPaths.server),
        Promise.all(
          auxFilePaths(canonicalDirectory).map(async (filePath) => ({
            path: filePath,
            sha256: await hashFileOrNull(filePath),
          })),
        ),
        Promise.all(
          compiled.inputFiles.map(async (filePath) => {
            const digest = await hashFileOrNull(filePath);
            return digest === null ? null : { path: filePath, sha256: digest };
          }),
        ),
      ]);
      if (rawInputs.some((entry) => entry === null)) return;
      const inputFiles = rawInputs.filter((entry): entry is { path: string; sha256: string } =>
        Boolean(entry),
      );
      const record: CompiledPluginCacheRecord = {
        version: CACHE_VERSION,
        builtinId: builtinId ?? null,
        entryPaths: { client: clientEntry, server: serverEntry },
        manifest: compiled.manifest,
        auxFiles,
        inputFiles,
        clientBundle: compiled.clientBundle,
        serverBundle: compiled.serverBundle,
      };
      writePrivateFileAtomicSync(
        this.cacheFilePath(canonicalDirectory),
        `${JSON.stringify(record)}\n`,
      );
    } catch {
      // Cache persistence is best-effort; plugins remain compiled in memory.
    }
  }
}
