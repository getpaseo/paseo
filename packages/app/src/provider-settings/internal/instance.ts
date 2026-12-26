// A provider instance is a config entry that extends a registered provider. These are the rules for
// making one.
import { CUSTOM_COMMAND_BASE } from "./custom-command";
import { firstFreeProviderId, slugify } from "./provider-id";

/** The registered provider a copy of this one extends, or null when there is none to copy. */
export function readBaseProviderId(
  entry: { provider: string; extends?: string },
  configured: Record<string, { extends?: string }>,
): string | null {
  const base = entry.extends ?? configured[entry.provider]?.extends ?? entry.provider;
  // ACP is how a custom or registry command is run, not a registered provider to copy.
  return base === CUSTOM_COMMAND_BASE ? null : base;
}

/** `<base>-<name>`, numbered until no provider holds it. */
export function createInstanceId(baseId: string, name: string, taken: ReadonlySet<string>): string {
  // Plugin provider ids may hold characters a configured provider id may not.
  const base = slugify(baseId);
  const label = slugify(name);
  const slug =
    label === base || label.startsWith(`${base}-`)
      ? label
      : [base, label].filter(Boolean).join("-");
  return firstFreeProviderId(slug, taken);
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
