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

function readRegistryIds(): string[] {
  return getAcpProviderCatalog().map((entry) => entry.id);
}

export function createCustomCommandId(name: string, taken: ReadonlySet<string>): string {
  const reserved = [CUSTOM_COMMAND_BASE, ...readRegistryIds()];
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

/**
 * The launch command of a provider made with Custom command, or null for any other provider. A
 * registry provider's command belongs to the registry.
 */
export function readCustomCommand(
  providerId: string,
  configured: Record<string, { extends?: string; command?: string[] }> | undefined,
): string[] | null {
  const entry = configured?.[providerId];
  if (entry?.extends !== CUSTOM_COMMAND_BASE || !entry.command) return null;
  return readRegistryIds().includes(providerId) ? null : entry.command;
}
