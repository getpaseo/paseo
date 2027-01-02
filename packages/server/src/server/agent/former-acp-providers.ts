// Catalog providers that moved from `extends: "acp"` to a bundled plugin with the same ID.
export const BUNDLED_FORMER_ACP_PROVIDERS: ReadonlyArray<{
  id: string;
  defaultCommand: readonly string[];
}> = [
  // COMPAT(gooseProvider): added in v0.17.0, remove after 2027-05-20 once legacy configs and handles have migrated.
  { id: "goose", defaultCommand: ["goose", "acp"] },
  // COMPAT(hermesProvider): added in v0.17.4, remove after 2027-05-23 once legacy configs and handles have migrated.
  { id: "hermes", defaultCommand: ["hermes", "acp"] },
  // COMPAT(mistralVibeProvider): added in v0.22.0, remove after 2027-12-19 once legacy configs and handles have migrated.
  { id: "mistral-vibe", defaultCommand: ["vibe-acp"] },
  // COMPAT(grokProvider): added in v0.24.0, remove after 2028-01-01 once legacy configs and handles have migrated.
  { id: "grok", defaultCommand: ["grok", "agent", "stdio"] },
  // COMPAT(cursorProvider): added in v0.24.0, remove after 2028-01-01 once legacy configs and handles have migrated.
  { id: "cursor", defaultCommand: ["cursor-agent", "acp"] },
];

export const FORMER_ACP_PROVIDER_IDS: ReadonlySet<string> = new Set(
  BUNDLED_FORMER_ACP_PROVIDERS.map(({ id }) => id),
);
