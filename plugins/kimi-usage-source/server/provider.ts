import { createHash } from "node:crypto";
import { runAcpProvider, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderConnection,
  ProviderInput,
  ProviderModel,
  ProviderRegistration,
  ProviderStatus,
  ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";
import {
  KIMI_ACCOUNTS,
  KIMI_BASE_MODELS,
  parseModelId,
  resolveKimiAccounts,
  type KimiAccount,
  type ResolvedKimiAccount,
} from "./accounts.js";

/**
 * Provider id intentionally matches the legacy/builtin usage-source binding
 * (`providers: ["kimi"]`). `kimi` is not in BUILTIN_PROVIDER_IDS, so registering
 * it here does not hit the builtin-id guard. The old `agents.providers.kimi` /
 * `kimi-b` derived overrides must be removed from config so they do not shadow
 * this plugin provider.
 */
export const KIMI_PROVIDER_ID = "kimi";
export const KIMI_PROVIDER_LABEL = "Kimi Code";
export const KIMI_PROVIDER_DESCRIPTION =
  "Kimi Code CLI exposed as one provider with Kimi A / Kimi B account homes.";

/** Default CLI launched for every session. */
const COMMAND = ["kimi", "acp"] as const;
const MISSING_LAUNCH =
  "Kimi Code requires Paseo to resolve the kimi launch before starting the CLI.";

/**
 * Namespace prefixed onto the delegate's catalog cache key. The old config
 * provider spawned the same `kimi acp` command, so without this prefix the
 * daemon reused its cached native-model catalog. Bump this version when the
 * catalog shape changes to force a fresh cache.
 */
export const CACHE_KEY_NAMESPACE = "kimi-code-multi:v2";

/** Native base model this plugin knows how to split into A/B accounts. */
const CONTROLLED_BASE_IDS = new Set(KIMI_BASE_MODELS.map((base) => base.id));

/**
 * Expand the peer ACP catalog: every controlled base model is emitted once per
 * account (`<base>@a`, `<base>@b`). The peer model's `thinkingOptions`,
 * `defaultThinkingOptionId`, `contextWindowMaxTokens`, label and aliases are
 * preserved. Non-controlled peer models are dropped so the selector never
 * offers an unmarked model with no account home. Modes and global catalog
 * settings are kept.
 */
export function buildKimiCatalog(
  peer: ProviderCatalog,
  accounts: readonly KimiAccount[] = KIMI_ACCOUNTS,
): ProviderCatalog {
  const peerById = new Map(peer.models.map((model) => [model.id, model]));
  const models: ProviderModel[] = [];
  let first = true;

  for (const base of KIMI_BASE_MODELS) {
    const peerModel = peerById.get(base.id);
    for (const account of accounts) {
      models.push({
        id: `${base.id}@${account.key}`,
        label: peerModel?.label ?? base.label,
        aliases: peerModel?.aliases ?? [base.id],
        description: account.label,
        thinkingOptions: peerModel?.thinkingOptions,
        defaultThinkingOptionId: peerModel?.defaultThinkingOptionId,
        contextWindowMaxTokens: peerModel?.contextWindowMaxTokens,
        isSelectable: peerModel?.isSelectable,
        metadata: { account: account.key, home: account.home, base: base.id },
        isDefault: first ? true : undefined,
      });
      first = false;
    }
  }

  // Default model: remap a controlled peer default onto its A row; an
  // uncontrolled peer default falls back to the first A row instead.
  let defaultModel: string | undefined = models[0]?.id;
  if (peer.defaultModel && CONTROLLED_BASE_IDS.has(peer.defaultModel) && accounts[0]) {
    defaultModel = `${peer.defaultModel}@${accounts[0].key}`;
  }

  return {
    models,
    modes: peer.modes,
    thinkingOptions: peer.thinkingOptions,
    defaultModel,
    defaultMode: peer.defaultMode,
    defaultThinkingOption: peer.defaultThinkingOption,
  };
}

export interface KimiCatalogDiscovery {
  catalog: ProviderCatalog;
  accounts: ResolvedKimiAccount[];
}

export interface DiscoverKimiCatalogOptions {
  env?: NodeJS.ProcessEnv;
  fetchApi?: typeof fetch;
}

export async function discoverKimiCatalog(
  peer: ProviderCatalog,
  { env = process.env, fetchApi = fetch }: DiscoverKimiCatalogOptions = {},
): Promise<KimiCatalogDiscovery> {
  const accounts = await resolveKimiAccounts({ env, fetchApi });
  return { catalog: buildKimiCatalog(peer, accounts), accounts };
}

export interface ManagedKimiProvider extends ProviderRegistration {
  dispose(): Promise<void>;
}

/**
 * Wrap an ACP delegate registration with the Kimi account-home lifecycle.
 *
 * Lifecycle mirrors deepseek-harness:
 *  - `connect(request)` opens one delegate connection; every session is spawned
 *    by the delegate behind that connection.
 *  - On `session.open` the selected account is resolved from the suffixed model
 *    id. The suffixed id is rewritten back to the native base id before the
 *    `kimi acp` child receives it, and the account's `KIMI_CODE_HOME` is
 *    injected into that session's env. Existing env vars are preserved;
 *    `process.env` is never mutated globally.
 *  - The account is fixed for the session: config events restore the suffix,
 *    same-account model changes forward the native id, and a cross-account
 *    configure is rejected instead of silently switching logins.
 *  - `close()` releases the per-session child; `dispose()` closes every tracked
 *    connection on plugin shutdown.
 */
export function wrapKimiProvider(
  delegate: ProviderRegistration,
  getAccounts: () => readonly KimiAccount[] = () => KIMI_ACCOUNTS,
  resolveAccounts: (env: NodeJS.ProcessEnv) => Promise<ResolvedKimiAccount[]> = (env) =>
    resolveKimiAccounts({ env }),
): ManagedKimiProvider {
  const tracked = new Set<ProviderConnection>();

  const wrapConnection = (base: ProviderConnection): ProviderConnection => {
    tracked.add(base);
    const sessionAccounts = new Map<string, string>();
    return {
      version: base.version,
      capabilities: base.capabilities,
      onEvent(listener) {
        return base.onEvent((event) => {
          // The CLI only understands the native model id, so it reports config
          // events without the account suffix. Put the suffix back before the
          // event reaches Paseo, or the conversation silently falls back to A.
          if (event.type === "session.config" && event.config.model) {
            const accountKey = sessionAccounts.get(event.sessionId);
            if (accountKey) {
              const nativeModel = parseModelId(event.config.model, getAccounts()).base;
              event = {
                ...event,
                config: { ...event.config, model: `${nativeModel}@${accountKey}` },
              };
            }
          }
          listener(event);
          if (event.type === "session.closed") sessionAccounts.delete(event.sessionId);
        });
      },
      async send(input: ProviderInput) {
        if (input.type === "session.open") {
          const { base: nativeModel, account } = parseModelId(input.config.model, getAccounts());
          sessionAccounts.set(input.sessionId, account.key);
          const env = {
            ...input.config.env,
            KIMI_CODE_HOME: account.home,
          };
          // Forward the native model id to the CLI; the suffixed id stays in
          // Paseo's own selection state. A fresh object is passed through; the
          // original input is not mutated.
          input = { ...input, config: { ...input.config, model: nativeModel, env } };
        } else if (input.type === "session.configure" && input.changes.model) {
          const accountKey = sessionAccounts.get(input.sessionId);
          if (accountKey) {
            const requested = parseModelId(input.changes.model, getAccounts());
            if (requested.account.key !== accountKey) {
              throw new Error(
                "Kimi accounts cannot be switched within a conversation. Start a new conversation to use another account.",
              );
            }
            input = {
              ...input,
              changes: { ...input.changes, model: requested.base },
            };
          }
        }
        await base.send(input);
        if (input.type === "session.close") sessionAccounts.delete(input.sessionId);
      },
      async close() {
        sessionAccounts.clear();
        tracked.delete(base);
        await base.close();
      },
    };
  };

  return {
    ...delegate,
    command: COMMAND,
    async getCatalogCacheKey(options) {
      const delegateKey = (await delegate.getCatalogCacheKey?.(options)) ?? "default";
      const accounts = await resolveAccounts(process.env);
      const orderedAccounts = [...accounts].sort((a, b) => a.home.localeCompare(b.home));
      const identities = orderedAccounts.map((account) => [
        account.home,
        account.userId ?? "",
        account.label ?? "",
      ]);
      const identityHash = createHash("sha256").update(JSON.stringify(identities)).digest("hex");
      return `${CACHE_KEY_NAMESPACE}:${delegateKey}:${identityHash}`;
    },
    async status(request: ProviderStatusRequest): Promise<ProviderStatus> {
      if (!request.launch) {
        return { available: false, diagnostic: MISSING_LAUNCH };
      }
      // The delegate resolves and spawns the real CLI per session; status only
      // confirms a launch was resolved here.
      return { available: true };
    },
    async connect(request) {
      const base = await delegate.connect(request);
      return wrapConnection(base);
    },
    async dispose() {
      await Promise.allSettled([...tracked].map((connection) => connection.close()));
      tracked.clear();
    },
  };
}

/** Build the registered Kimi Code provider. */
export function createKimiCodeProvider(): ManagedKimiProvider {
  let accounts: readonly KimiAccount[] = KIMI_ACCOUNTS;
  const catalogTransformer: AcpTransformer = {
    async discover(peer) {
      const discovered = await discoverKimiCatalog(peer);
      accounts = discovered.accounts;
      return discovered.catalog;
    },
  };
  const delegate = runAcpProvider({
    id: KIMI_PROVIDER_ID,
    label: KIMI_PROVIDER_LABEL,
    description: KIMI_PROVIDER_DESCRIPTION,
    icon: "icon.svg",
    command: COMMAND,
    transformers: [catalogTransformer],
    acpOptions: { perModelThinkingOptions: true },
  });
  return wrapKimiProvider(delegate, () => accounts);
}
