import { z } from "zod";

export const PluginIdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);
// Semver validation belongs at the manifest/runtime boundary, not on the wire.
export const PluginRequirementsSchema = z.object({
  paseo: z.string().optional(),
  app: z.string().optional(),
});
export type PluginRequirements = z.infer<typeof PluginRequirementsSchema>;

/**
 * How long a plugin provider may take to finish connecting, in milliseconds.
 * Optional: plugins that omit it keep the daemon default (30s). The schema
 * only accepts positive integers; the runtime clamps it to [1s, 300s].
 */
export const PluginProviderConnectTimeoutMsSchema = z.number().int().positive().optional();
export type PluginProviderConnectTimeoutMs = z.infer<typeof PluginProviderConnectTimeoutMsSchema>;

export const DirectoryPluginSourceSchema = z.object({
  source: z.literal("directory"),
  path: z.string().min(1),
  enabled: z.boolean().optional(),
  // COMPAT(pluginRequired): added in v0.20.4, older configs and daemons omit this field; remove compat note after 2027-06-09.
  required: z.boolean().optional(),
});

export const PluginSourceSchema = z.discriminatedUnion("source", [DirectoryPluginSourceSchema]);

export type PluginSource = z.infer<typeof PluginSourceSchema>;
