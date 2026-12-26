// A custom command provider is a config entry that extends ACP with a command the user typed.
// A registry provider is stored the same way under its registry ID, so a custom command never
// takes one.
import { getAcpProviderCatalog } from "@/hooks/use-acp-provider-catalog";
import { firstFreeProviderId, slugify } from "./provider-id";

export const CUSTOM_COMMAND_BASE = "acp";

export interface NewCustomCommand {
  name: string;
  command: string[];
}

export function createCustomCommandId(name: string, taken: ReadonlySet<string>): string {
  const registry = getAcpProviderCatalog().map((entry) => entry.id);
  const reserved = [CUSTOM_COMMAND_BASE, ...registry];
  return firstFreeProviderId(slugify(name), new Set([...taken, ...reserved]));
}

/** The config entry that adds a custom command provider. */
export function newCustomCommandConfig({ name, command }: NewCustomCommand): {
  extends: string;
  label: string;
  command: string[];
} {
  return { extends: CUSTOM_COMMAND_BASE, label: name.trim(), command };
}
