export interface ProviderModelReference {
  provider: string;
  /** Null when the value names only a provider. */
  model: string | null;
}

/**
 * Reads `<provider>/<model>`. Only the first slash separates them, because a model ID may contain
 * its own. Null when the value names no provider.
 */
export function parseProviderModel(value: string): ProviderModelReference | null {
  const separator = value.indexOf("/");
  const provider = (separator === -1 ? value : value.slice(0, separator)).trim();
  const model = separator === -1 ? "" : value.slice(separator + 1).trim();
  return provider ? { provider, model: model || null } : null;
}
