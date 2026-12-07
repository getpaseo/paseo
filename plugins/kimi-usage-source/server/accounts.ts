import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Account (access point) definition for the single Kimi Code provider.
 *
 * The selector shows one provider entry; each base model is expanded once per
 * account. The selected account's home becomes the `KIMI_CODE_HOME` env var for
 * that session's `kimi acp` child process.
 */
export interface KimiAccount {
  /** Short account key used in the model id suffix, e.g. `a` / `b`. */
  key: string;
  /** Human label shown next to the model row. */
  label: string;
  /** Absolute CLI home directory for this account. */
  home: string;
}

export interface KimiBaseModel {
  /** Native model id the `kimi` CLI understands, e.g. `kimi-code/k3.1-pro`. */
  id: string;
  /** Display label for the model. */
  label: string;
}

/** A = default local home; B = second isolated home. */
export const KIMI_ACCOUNTS: readonly KimiAccount[] = [
  { key: "a", label: "Kimi A", home: join(homedir(), ".kimi-code") },
  { key: "b", label: "Kimi B", home: join(homedir(), ".kimi-code-b") },
];

/** Base models advertised under every account. */
export const KIMI_BASE_MODELS: readonly KimiBaseModel[] = [
  { id: "kimi-code/k3", label: "K3" },
  { id: "kimi-code/k3.1-pro", label: "K3.1 Pro" },
  { id: "kimi-code/k3.1-pro-highspeed", label: "K3.1 Pro Highspeed" },
];

/** Account used when a model id carries no (or an unknown) account suffix. */
export const DEFAULT_ACCOUNT_KEY = "a";

export function accountByKey(key: string | undefined): KimiAccount {
  return KIMI_ACCOUNTS.find((account) => account.key === key) ?? KIMI_ACCOUNTS[0];
}

export interface ParsedModelId {
  /** Native base model id without the account suffix. */
  base: string;
  account: KimiAccount;
}

/**
 * Split a plugin model id into its base model and account.
 * Format: `<baseModelId>@<accountKey>`, e.g. `kimi-code/k3.1-pro@b`.
 * A missing or unknown suffix resolves to the default account (A).
 */
export function parseModelId(modelId: string | undefined): ParsedModelId {
  if (!modelId) {
    return { base: "", account: accountByKey(DEFAULT_ACCOUNT_KEY) };
  }
  const at = modelId.lastIndexOf("@");
  if (at === -1) {
    return { base: modelId, account: accountByKey(DEFAULT_ACCOUNT_KEY) };
  }
  const base = modelId.slice(0, at);
  const key = modelId.slice(at + 1);
  return { base, account: accountByKey(key) };
}

/**
 * Build the per-session child-process env. The selected account's
 * `KIMI_CODE_HOME` is overlaid on top of any existing session env; existing
 * vars are preserved. The plugin never mutates `process.env` globally.
 */
export function resolveSessionEnv(config: {
  model?: string;
  env?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const { account } = parseModelId(config.model);
  return { ...config.env, KIMI_CODE_HOME: account.home };
}
