import type {
  NativeSessionStoreInstance,
  ProviderInstanceIdentity,
} from "../../agent-sdk-types.js";
import type { ProviderInstanceOverride } from "../../provider-instances/index.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { codexModelProvider, normalizeOpenAICompatibleBaseUrl } from "./model-provider.js";

// These native provider identities belong to Codex, not to an older custom
// Paseo provider. Never include them in a custom provider's legacy import scan.
const CODEX_BUILTIN_MODEL_PROVIDER_IDS = new Set([
  "openai",
  "ollama",
  "lmstudio",
  "amazon-bedrock",
  "amazon-bedrock-runtime",
  "gcp",
]);

/** The instance's own env wins, even when it explicitly clears the endpoint. */
export function codexInstanceEndpoint(
  instance: NativeSessionStoreInstance,
  settings: ProviderInstanceOverride["instanceSettings"],
) {
  const configured = typeof settings?.baseUrl === "string" ? settings.baseUrl.trim() : "";
  return {
    baseUrl: instance.env.OPENAI_BASE_URL ?? (configured || undefined),
    usesAmbientLogin: !instance.directories.codexHome && settings?.credentialSource !== "api_key",
  };
}

function customEndpoint(id: string, endpoint: string | undefined) {
  if (typeof endpoint !== "string") return undefined;
  const baseUrl = normalizeOpenAICompatibleBaseUrl(endpoint);
  if (!baseUrl) return undefined;
  return {
    baseUrl,
    // Codex resolves existing threads using the provider key saved on the thread.
    sessionAlias: CODEX_BUILTIN_MODEL_PROVIDER_IDS.has(id) ? undefined : id,
  };
}

/** Compute ownership from saved inputs alone, even for profiles that cannot launch. */
export function codexSessionAlias(
  id: string,
  input: {
    runtimeSettings?: ProviderRuntimeSettings;
    instancePort?: NativeSessionStoreInstance;
    instance?: ProviderInstanceOverride;
  },
): string | undefined {
  let endpoint = input.runtimeSettings?.env?.OPENAI_BASE_URL;
  if (input.instancePort) {
    const { baseUrl, usesAmbientLogin } = codexInstanceEndpoint(
      input.instancePort,
      input.instance?.instanceSettings,
    );
    endpoint = baseUrl ?? (usesAmbientLogin ? endpoint : undefined);
  }
  return customEndpoint(id, endpoint)?.sessionAlias;
}

export interface CodexCustomProviderConfig {
  model_provider: string;
  model_providers: Record<string, Record<string, unknown>>;
}

export function buildCodexCustomProviderConfig(
  runtimeSettings: ProviderRuntimeSettings | undefined,
  providerInstance: ProviderInstanceIdentity | undefined,
): CodexCustomProviderConfig | null {
  if (providerInstance?.extends !== "codex") return null;
  const endpoint = customEndpoint(providerInstance.id, runtimeSettings?.env?.OPENAI_BASE_URL);
  if (!endpoint) return null;
  const { key, config } = codexModelProvider({
    providerId: providerInstance.id,
    name: providerInstance.label,
    baseUrl: endpoint.baseUrl,
    usesEnvironmentKey: Boolean(runtimeSettings?.env?.OPENAI_API_KEY?.trim()),
  });
  return {
    model_provider: key,
    model_providers: {
      [key]: config,
      ...(endpoint.sessionAlias ? { [endpoint.sessionAlias]: config } : {}),
    },
  };
}
