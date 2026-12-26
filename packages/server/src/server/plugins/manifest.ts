import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { PluginIdSchema, PluginRequirementsSchema } from "@getpaseo/protocol/messages";
import {
  assertPluginCompatibility,
  validatePluginRequirements,
} from "@getpaseo/protocol/plugin-requirements";

const MANIFEST_FILENAME = "paseo-plugin.json";
const PluginBuildCommandSchema = z
  .array(z.string().refine((argument) => argument.trim().length > 0))
  .min(1);
// Manifest asset paths use forward slashes and stay inside the plugin package.
const PluginAssetPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value === value.trim() &&
      !value.startsWith("/") &&
      !/[\\:?#\p{Cc}]/u.test(value) &&
      !value.split("/").includes("..") &&
      !value.endsWith("/") &&
      value.split("/").at(-1) !== ".",
    "Expected a relative file path inside the plugin package",
  );
// Heap limits for the plugin's server subprocess, mapped to the matching V8 flags. Numbers only:
// a manifest never contributes free-form Node or V8 arguments.
export const PLUGIN_SERVER_HEAP_BOUNDS = {
  maxSemiSpaceMb: { min: 1, max: 64 },
  maxOldSpaceMb: { min: 64, max: 16384 },
} as const;
const boundedMegabytes = (bounds: { min: number; max: number }) =>
  z.number().int().min(bounds.min).max(bounds.max).optional();
const PluginServerHeapSchema = z.strictObject({
  maxSemiSpaceMb: boundedMegabytes(PLUGIN_SERVER_HEAP_BOUNDS.maxSemiSpaceMb),
  maxOldSpaceMb: boundedMegabytes(PLUGIN_SERVER_HEAP_BOUNDS.maxOldSpaceMb),
});
export type PluginServerHeap = z.infer<typeof PluginServerHeapSchema>;

const PluginManifestSchema = z.object({
  id: PluginIdSchema,
  name: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).optional(),
  icon: PluginAssetPathSchema.refine(
    (value) => /\.png$/i.test(value),
    "Expected a relative path to a PNG",
  ).optional(),
  media: z.array(z.union([PluginAssetPathSchema, z.url({ protocol: /^https$/ })])).optional(),
  requirements: PluginRequirementsSchema.strip().optional(),
  build: z.array(PluginBuildCommandSchema).min(1).optional(),
  serverHeap: PluginServerHeapSchema.optional(),
});

const KNOWN_REQUIREMENT_KEYS = new Set(Object.keys(PluginRequirementsSchema.shape));

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export async function readPluginManifest(directory: string): Promise<PluginManifest> {
  const manifestPath = path.join(directory, MANIFEST_FILENAME);
  const info = await stat(manifestPath).catch(() => null);
  if (!info?.isFile()) throw new Error(`Plugin manifest is missing: ${manifestPath}`);
  const raw: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  const rawRequirements =
    typeof raw === "object" && raw !== null ? Reflect.get(raw, "requirements") : undefined;
  if (
    typeof rawRequirements === "object" &&
    rawRequirements !== null &&
    !Array.isArray(rawRequirements)
  ) {
    const unknown = Object.keys(rawRequirements).filter((key) => !KNOWN_REQUIREMENT_KEYS.has(key));
    if (unknown.length > 0) {
      console.warn(
        `[Plugins] Manifest ${manifestPath} ignored unknown requirements keys: ${unknown.join(", ")}`,
      );
    }
  }
  const manifest = PluginManifestSchema.parse(raw);
  validatePluginRequirements(manifest.requirements);
  return manifest;
}

/** The manifest of a plugin this daemon is about to run: right ID, satisfied requirements. */
export async function readDaemonPluginManifest(input: {
  directory: string;
  version: string;
  builtinId?: string;
}): Promise<PluginManifest> {
  const { directory, version, builtinId } = input;
  const manifest = await readPluginManifest(directory);
  if (builtinId !== undefined && manifest.id !== builtinId) {
    throw new Error(`Built-in plugin ${builtinId} has manifest ID ${manifest.id}`);
  }
  assertPluginCompatibility({ ...manifest, version, runtime: "daemon" });
  return manifest;
}
