import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";

// A provider instance is a config entry that extends a registered provider. These are the rules for
// making one.

/** A custom agent command extends this; it is not a registered provider, so it cannot be copied. */
const CUSTOM_COMMAND_BASE = "acp";

/** The registered provider a copy of this one extends, or null when there is none to copy. */
export function readBaseProviderId(
  entry: { provider: string; extends?: string },
  configured: Record<string, { extends?: string }>,
): string | null {
  const base = entry.extends ?? configured[entry.provider]?.extends ?? entry.provider;
  return base === CUSTOM_COMMAND_BASE ? null : base;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** `<base>-<name>`, numbered until no provider holds it. A built-in ID is always held. */
export function createInstanceId(baseId: string, name: string, taken: ReadonlySet<string>): string {
  // Plugin provider ids may hold characters a configured provider id may not.
  const base = slugify(baseId);
  const label = slugify(name);
  const slug =
    label === base || label.startsWith(`${base}-`)
      ? label
      : [base, label].filter(Boolean).join("-");
  const stem = /^[a-z]/.test(slug) ? slug : `provider-${slug}`;
  let id = stem;
  for (let suffix = 2; taken.has(id) || BUILTIN_PROVIDER_IDS.includes(id); suffix += 1) {
    id = `${stem}-${suffix}`;
  }
  return id;
}

export interface NewInstance {
  baseId: string;
  name: string;
}

/** The config entry that adds an instance of `baseId`. */
export function newInstanceConfig({ baseId, name }: NewInstance): {
  extends: string;
  label: string;
} {
  return {
    extends: baseId,
    label: name.trim(),
  };
}

/** The words of Remove's confirmation: what removing this provider deletes. */
export function readRemovalMessage(entry: {
  extends?: string;
  instanceSettings?: { fields: readonly { type: string }[] };
}) {
  if (entry.instanceSettings?.fields.some((field) => field.type === "directory"))
    return "settings.providers.instance.removeDirectory" as const;
  if (!entry.extends) return "settings.providers.remove.confirmMessage" as const;
  return "settings.providers.instance.removeMessageWithoutFolder" as const;
}
