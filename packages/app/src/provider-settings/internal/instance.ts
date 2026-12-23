import {
  DirectoryFieldValueSchema,
  type ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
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

/** `<base>-<name>`, numbered until no provider holds it. */
export function createInstanceId(baseId: string, name: string, taken: ReadonlySet<string>): string {
  // Plugin provider ids may hold characters a configured provider id may not.
  const slug = [slugify(baseId), slugify(name)].filter(Boolean).join("-");
  const stem = /^[a-z]/.test(slug) ? slug : `provider-${slug}`;
  let id = stem;
  for (let suffix = 2; taken.has(id); suffix += 1) {
    id = `${stem}-${suffix}`;
  }
  return id;
}

export interface NewInstance {
  baseId: string;
  name: string;
  instanceDir: boolean;
}

/** The config entry that adds an instance of `baseId`. */
export function newInstanceConfig({ baseId, name, instanceDir }: NewInstance): {
  extends: string;
  label: string;
  instanceDir?: true;
} {
  return {
    extends: baseId,
    label: name.trim(),
    ...(instanceDir ? { instanceDir: true as const } : {}),
  };
}

/** What removing a provider deletes, as the words shown beside Remove and in its confirmation. */
export function readRemovalCopy(
  entry: { extends?: string; instanceSettings?: ProviderInstanceSettingsSnapshot },
  configured: { instanceDir?: boolean } | undefined,
) {
  if (!entry.extends) {
    return {
      hint: ["settings.providers.detail.removeHint"],
      message: ["settings.providers.remove.confirmMessage"],
    } as const;
  }
  const settings = entry.instanceSettings;
  const directories = settings?.fields.filter((field) => field.type === "directory") ?? [];
  const modes = new Set(
    directories.map(
      (field) => DirectoryFieldValueSchema.safeParse(settings?.values[field.key]).data?.mode,
    ),
  );
  const managed = configured?.instanceDir || modes.has("managed");
  // The host remembers ownership after a mode switch. Its snapshot only gives the
  // prospective path, so a default or custom selection cannot rule out deletion.
  const consequences = [
    ...(!managed && directories.length
      ? ["settings.providers.instance.removeManaged" as const]
      : []),
    ...(modes.has("custom") ? ["settings.providers.instance.customHint" as const] : []),
  ];
  return {
    hint: [
      managed
        ? "settings.providers.instance.removeHint"
        : "settings.providers.instance.removeHintWithoutFolder",
      ...consequences,
    ],
    message: [
      managed
        ? "settings.providers.instance.removeMessage"
        : "settings.providers.instance.removeMessageWithoutFolder",
      ...consequences,
    ],
  } as const;
}
