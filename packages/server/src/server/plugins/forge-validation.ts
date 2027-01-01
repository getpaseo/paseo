import {
  FORGE_RESULT_SCHEMAS,
  OPTIONAL_FORGE_SERVICE_METHODS,
  PLUGIN_FORGE_SERVICE_METHODS,
  type PluginForgeServerProviderDescriptor,
  type PluginForgeServiceMethod,
  type PullRequestCheckoutTarget,
} from "@getpaseo/plugin/internal/forge";
import { normalizeHost } from "@getpaseo/protocol/git-remote";
import { z } from "zod";
import { describeHeadRepository } from "../../utils/change-request-checkout.js";

const RequiredTextSchema = z.string().trim().min(1);
const RequiredForgeServiceMethods = PLUGIN_FORGE_SERVICE_METHODS.filter(
  (method) => !OPTIONAL_FORGE_SERVICE_METHODS.has(method),
);

const hasDuplicates = (values: readonly string[]): boolean =>
  new Set(values).size !== values.length;

const ForgeDefinitionSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
    displayName: RequiredTextSchema,
    changeRequestAbbrev: RequiredTextSchema,
    changeRequestNoun: RequiredTextSchema,
    changeRequestNumberPrefix: RequiredTextSchema,
    issueNumberPrefix: RequiredTextSchema,
    signIn: z
      .object({
        cli: RequiredTextSchema,
        command: RequiredTextSchema,
        hostnameFlag: RequiredTextSchema.optional(),
      })
      .nullable(),
    cloudHosts: z.array(RequiredTextSchema).optional(),
  })
  .superRefine((definition, context) => {
    const normalizedHosts = (definition.cloudHosts ?? []).map(normalizeHost);
    if (normalizedHosts.some((host) => host.length === 0)) {
      context.addIssue({ code: "custom", message: "Forge cloud hosts cannot be empty" });
    }
    if (hasDuplicates(normalizedHosts)) {
      context.addIssue({ code: "custom", message: "Forge cloud hosts must be unique" });
    }
  });

export const ForgeProviderDescriptorSchema = z
  .object({
    definition: ForgeDefinitionSchema,
    methods: z.array(z.enum(PLUGIN_FORGE_SERVICE_METHODS)),
    authProbeCanThrow: z.boolean(),
    supportsCrossRepoCheckoutWithoutRefs: z.boolean(),
    hasProbeHost: z.boolean(),
  })
  .superRefine((descriptor, context) => {
    const methods = new Set(descriptor.methods);
    if (methods.size !== descriptor.methods.length) {
      context.addIssue({ code: "custom", message: "Forge provider methods must be unique" });
    }
    for (const method of RequiredForgeServiceMethods) {
      if (!methods.has(method)) {
        context.addIssue({ code: "custom", message: `Forge provider must implement ${method}` });
      }
    }
  });

const ForgeProviderDescriptorsSchema = z
  .array(ForgeProviderDescriptorSchema)
  .superRefine((descriptors, context) => {
    if (hasDuplicates(descriptors.map((descriptor) => descriptor.definition.id))) {
      context.addIssue({ code: "custom", message: "Forge provider ids must be unique" });
    }
  });

export function parsePluginForgeProviderDescriptors(
  value: unknown,
): PluginForgeServerProviderDescriptor[] {
  return ForgeProviderDescriptorsSchema.parse(value) as PluginForgeServerProviderDescriptor[];
}

export function parsePluginForgeResult(
  method: PluginForgeServiceMethod | "probeHost",
  value: unknown,
): unknown {
  const parsed = FORGE_RESULT_SCHEMAS[method].safeParse(value);
  if (!parsed.success) {
    throw new Error(`Plugin forge ${method} returned invalid output: ${parsed.error.message}`);
  }
  if (method === "getPullRequestCheckoutTarget") {
    const target = parsed.data as PullRequestCheckoutTarget;
    const headTrust =
      target.headTrust ??
      (!target.isCrossRepository && target.headRefKind !== "pull-ref"
        ? { trusted: true as const }
        : { trusted: false as const, headRepository: describeHeadRepository(target) });
    return { ...target, headTrust };
  }
  return parsed.data;
}
