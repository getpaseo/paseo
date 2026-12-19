import type pino from "pino";
import { createHash } from "node:crypto";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import {
  isGlobalProviderSnapshotKey,
  resolveSnapshotCwd,
  sameSnapshotRecords,
  type ProviderSnapshotManager,
  type ProviderSnapshot,
  type ProviderSnapshotTransition,
} from "../../agent/provider-snapshot-manager.js";
import {
  filterSelectableAgentModels,
  type AgentOptionControl,
  type AgentProvider,
  type AgentSessionConfig,
  type ProviderSnapshotEntry,
} from "../../agent/agent-sdk-types.js";
import type { ProviderAvailability } from "../../agent/agent-manager.js";
import { featuresFromControls } from "@getpaseo/protocol/option-controls";
import { foldFeatureValues } from "../../agent/option-controls.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { expandTilde } from "../../../utils/path.js";

// COMPAT(customModeIcons): the only mode icons known to clients before v0.1.84. Any
// other icon name is downgraded to "ShieldCheck" for those clients.
const LEGACY_MODE_ICONS = new Set<string>([
  "ShieldCheck",
  "ShieldAlert",
  "ShieldOff",
  "ShieldQuestionMark",
]);

/**
 * The collaborators a provider-catalog request reaches that are NOT part of the
 * provider domain. Two are CLIENT-COMPAT predicates the Session shell owns because
 * agent-lifecycle shares the visibility gate: both read client state (appVersion /
 * capabilities) LIVE, mutated post-construction via updateAppVersion /
 * updateClientCapabilities. The two agent-control reads expose provider availability
 * and draft features the AgentManager owns.
 */
const PROVIDER_LOGIN_FORBIDDEN =
  "Logging in a provider needs owner access to this host (daemon and access management).";

export interface ProviderCatalogSessionHost {
  emit(msg: SessionOutboundMessage): void;
  // COMPAT(providersSnapshot): visibility gating for older clients lives on the shell
  // (agent-lifecycle shares it). Reads appVersion live.
  isProviderVisibleToClient(provider: string): boolean;
  // COMPAT(customModeIcons): reads clientCapabilities live.
  supportsCustomModeIcons(): boolean;
  supportsCompactProviderSnapshots(): boolean;
  supportsProviderSnapshotReferences(): boolean;
  publishSnapshot(project: () => SessionOutboundMessage | null): void;
  listProviderAvailability(): Promise<ProviderAvailability[]>;
  invalidateProviderAvailability?: (provider?: AgentProvider) => void;
  listDraftControls(
    config: AgentSessionConfig,
  ): Promise<{ controls: AgentOptionControl[]; options: ProviderOptions }>;
  /** Owns the provider logins this client starts; they stop when the session ends. */
  readonly sessionId: string;
  /**
   * A login changes the account every agent of the provider on this host uses, so it takes the
   * owner's authority: daemon management and access management together.
   */
  allowsProviderLogin(): boolean;
}

export interface ProviderCatalogSessionOptions {
  host: ProviderCatalogSessionHost;
  providerSnapshotManager: ProviderSnapshotManager;
  logger: pino.Logger;
}

/**
 * A client's provider catalog surface: model / mode / feature listing, the providers
 * snapshot push + pull, and provider diagnostics. The snapshot PUSH (start) and
 * every PULL handler gate visibility and downgrade mode icons through the SAME predicates,
 * so an older client sees one consistent provider set across both paths — the COMPAT
 * invariant the shell could only enforce by code proximity before this carve.
 */
export class ProviderCatalogSession {
  private readonly host: ProviderCatalogSessionHost;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private readonly logger: pino.Logger;
  private unsubscribeSnapshotEvents: (() => void) | null = null;

  constructor(options: ProviderCatalogSessionOptions) {
    this.host = options.host;
    this.providerSnapshotManager = options.providerSnapshotManager;
    this.logger = options.logger;
  }

  get isObserving(): boolean {
    return this.unsubscribeSnapshotEvents !== null;
  }

  start(): void {
    if (this.unsubscribeSnapshotEvents) return;
    const handleProviderSnapshotChange = (transition: ProviderSnapshotTransition) => {
      this.host.publishSnapshot(() => {
        const previous = this.visibleSnapshot(transition.previous);
        const current = this.visibleSnapshot(transition.current);
        // This projection runs only for a live observing consumer. Invalidation is use
        // even if another invalidation arrived while the public snapshot was already loading.
        const invalidated = transition.invalidatedProviders?.filter((provider) =>
          this.host.isProviderVisibleToClient(provider),
        );
        if (invalidated?.length)
          void this.providerSnapshotManager
            .warmUpSnapshotForCwd({
              cwd: isGlobalProviderSnapshotKey(current.cwd) ? undefined : current.cwd,
              providers: invalidated,
            })
            .catch((error) =>
              this.logger.error({ err: error }, "Failed to load observed provider snapshot"),
            );
        if (sameSnapshotRecords(previous.records, current.records)) return null;
        return { type: "providers_snapshot_update", payload: this.snapshotPayload(current) };
      });
    };
    this.providerSnapshotManager.on("change", handleProviderSnapshotChange);
    this.unsubscribeSnapshotEvents = () => {
      this.providerSnapshotManager.off("change", handleProviderSnapshotChange);
    };
  }

  dispose(): void {
    if (this.unsubscribeSnapshotEvents) {
      this.unsubscribeSnapshotEvents();
      this.unsubscribeSnapshotEvents = null;
    }
    this.providerSnapshotManager.logins.cancelOwnedBy(this.host.sessionId);
  }

  // COMPAT(customModeIcons): rewrite icons unknown to v0.1.83 clients (whose MODE_ICONS
  // map is a closed enum and would render `undefined`, crashing in render). Drop
  // this and the cap gate when floor >= v0.1.84.
  private downgradeModeIconsForClient<T extends { icon?: string }>(
    modes: T[],
    customModeIcons = this.host.supportsCustomModeIcons(),
  ): T[] {
    if (customModeIcons) return modes;
    return modes.map((mode) =>
      mode.icon && !LEGACY_MODE_ICONS.has(mode.icon) ? { ...mode, icon: "ShieldCheck" } : mode,
    );
  }

  private visibleSnapshot(snapshot: ProviderSnapshot): ProviderSnapshot {
    // COMPAT(providersSnapshot): use the shell's current visibility policy for both sides.
    return {
      ...snapshot,
      records: snapshot.records.filter(({ entry }) =>
        this.host.isProviderVisibleToClient(entry.provider),
      ),
    };
  }

  private snapshotPayload(
    snapshot: ProviderSnapshot,
    request?: { ifNoneMatch?: string; knownHashes?: string[] },
  ) {
    const { records } = snapshot;
    const customModeIcons = this.host.supportsCustomModeIcons();
    const compact = this.host.supportsCompactProviderSnapshots();
    const references = this.host.supportsProviderSnapshotReferences();
    const envelope = {
      ...(!isGlobalProviderSnapshotKey(snapshot.cwd) ? { cwd: snapshot.cwd } : {}),
      generatedAt: new Date().toISOString(),
    };
    const clientEntries = () =>
      records.map(({ entry }) =>
        entry.modes && !customModeIcons
          ? { ...entry, modes: this.downgradeModeIconsForClient(entry.modes, customModeIcons) }
          : entry,
      );
    if (!compact) {
      return { ...envelope, entries: clientEntries() };
    }

    // COMPAT(providerSnapshotReferences): added in v0.7.2, remove legacy full
    // pushes and embedded freshness after 2027-03-06 once the client floor supports references.
    const snapshotHash = createHash("sha256")
      .update(
        JSON.stringify([
          "paseo.providers-snapshot/1",
          references ? "references" : "embedded",
          customModeIcons ? "icons" : "legacy-icons",
          records.map(({ entry, contentHash }) => [
            entry.provider,
            contentHash,
            references ? null : (entry.fetchedAt ?? null),
          ]),
        ]),
      )
      .digest("base64url");
    const fetchedAt = references
      ? Object.fromEntries(
          records.flatMap(({ entry }) =>
            entry.fetchedAt ? [[entry.provider, entry.fetchedAt]] : [],
          ),
        )
      : undefined;
    const identified = { ...envelope, entries: [], snapshotHash, fetchedAt };
    // The body is identified by its content, so a hash the client holds for another
    // directory answers this one too.
    // COMPAT(providerSnapshotKnownHashes): clients before v0.21.3 name only `ifNoneMatch`;
    // stop reading it after 2027-06-13 once the client floor is v0.21.3.
    if (
      request &&
      (request.ifNoneMatch === snapshotHash || request.knownHashes?.includes(snapshotHash))
    ) {
      return { ...identified, notModified: true as const };
    }
    if (!request && references) return identified;

    const entries = clientEntries();
    const content = references
      ? entries.map(({ fetchedAt: _fetchedAt, ...entry }) => entry)
      : entries;
    return { ...identified, compactSnapshot: compactProviderSnapshot(content) };
  }

  private emitProviderDisabledResponse(
    kind: "models" | "modes",
    provider: AgentProvider,
    requestId: string,
    fetchedAt: string,
  ): void {
    const payload = {
      provider,
      error: `Provider ${provider} is disabled`,
      fetchedAt,
      requestId,
    };
    if (kind === "models") {
      this.host.emit({ type: "list_provider_models_response", payload });
    } else {
      this.host.emit({ type: "list_provider_modes_response", payload });
    }
  }

  async handleListProviderModelsRequest(
    msg: Extract<SessionInboundMessage, { type: "list_provider_models_request" }>,
  ): Promise<void> {
    const cwd = resolveCatalogRequestCwd(msg.cwd);
    const fetchedAt = new Date().toISOString();

    const entry = await this.getProviderSnapshotEntryForRead(cwd, msg.provider);

    if (!entry) {
      this.host.emit({
        type: "list_provider_models_response",
        payload: {
          provider: msg.provider,
          error: `Unknown provider: ${msg.provider}`,
          fetchedAt,
          requestId: msg.requestId,
        },
      });
      return;
    }

    if (!entry.enabled) {
      this.emitProviderDisabledResponse("models", msg.provider, msg.requestId, fetchedAt);
      return;
    }

    if (entry.status === "ready") {
      this.host.emit({
        type: "list_provider_models_response",
        payload: {
          provider: msg.provider,
          models: filterSelectableAgentModels(entry.models),
          error: null,
          fetchedAt: entry.fetchedAt ?? fetchedAt,
          requestId: msg.requestId,
        },
      });
      return;
    }

    const errorMessage =
      entry.status === "error"
        ? (entry.error ?? `Failed to list models for ${msg.provider}`)
        : `Provider ${msg.provider} is not available`;

    this.host.emit({
      type: "list_provider_models_response",
      payload: {
        provider: msg.provider,
        error: errorMessage,
        fetchedAt,
        requestId: msg.requestId,
      },
    });
  }

  async handleListProviderModesRequest(
    msg: Extract<SessionInboundMessage, { type: "list_provider_modes_request" }>,
  ): Promise<void> {
    const fetchedAt = new Date().toISOString();
    const cwd = resolveCatalogRequestCwd(msg.cwd);
    const entry = await this.getProviderSnapshotEntryForRead(cwd, msg.provider);

    if (!entry) {
      this.host.emit({
        type: "list_provider_modes_response",
        payload: {
          provider: msg.provider,
          error: `Unknown provider: ${msg.provider}`,
          fetchedAt,
          requestId: msg.requestId,
        },
      });
      return;
    }

    if (!entry.enabled) {
      this.emitProviderDisabledResponse("modes", msg.provider, msg.requestId, fetchedAt);
      return;
    }

    if (entry.status === "ready") {
      this.host.emit({
        type: "list_provider_modes_response",
        payload: {
          provider: msg.provider,
          modes: this.downgradeModeIconsForClient(entry.modes ?? []),
          error: null,
          fetchedAt: entry.fetchedAt ?? fetchedAt,
          requestId: msg.requestId,
        },
      });
      return;
    }

    const errorMessage =
      entry.status === "error"
        ? (entry.error ?? `Failed to list modes for ${msg.provider}`)
        : `Provider ${msg.provider} is not available`;

    this.host.emit({
      type: "list_provider_modes_response",
      payload: {
        provider: msg.provider,
        error: errorMessage,
        fetchedAt,
        requestId: msg.requestId,
      },
    });
  }

  private async getProviderSnapshotEntryForRead(
    cwd: string | undefined,
    provider: AgentProvider,
  ): Promise<ProviderSnapshotEntry | undefined> {
    const manager = this.providerSnapshotManager;
    const findEntry = () =>
      manager.getSnapshot(cwd).records.find(({ entry }) => entry.provider === provider)?.entry;

    let entry = findEntry();
    if (entry && !entry.enabled) {
      return entry;
    }
    if (!entry || entry.status === "loading") {
      // Awaits the in-flight warmup (deduped per-cwd) so old clients still get
      // a resolved answer rather than a loading placeholder.
      await manager.warmUpSnapshotForCwd({ cwd, providers: [provider] });
      entry = findEntry();
    }
    return entry;
  }

  private buildDraftAgentSessionConfig(draftConfig: {
    provider: AgentProvider;
    cwd: string;
    modeId?: string;
    model?: string;
    thinkingOptionId?: string;
    featureValues?: Record<string, unknown>;
    providerOptions?: ProviderOptions;
  }): AgentSessionConfig {
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
    const { providerOptions } = foldFeatureValues(draftConfig);
    return {
      provider: draftConfig.provider,
      cwd: expandTilde(draftConfig.cwd),
      ...(draftConfig.modeId ? { modeId: draftConfig.modeId } : {}),
      ...(draftConfig.model ? { model: draftConfig.model } : {}),
      ...(draftConfig.thinkingOptionId ? { thinkingOptionId: draftConfig.thinkingOptionId } : {}),
      ...(providerOptions ? { providerOptions } : {}),
    };
  }

  async handleProviderControlsListRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.controls.list.request" }>,
  ): Promise<void> {
    const fetchedAt = new Date().toISOString();
    const provider = msg.draftConfig.provider;
    try {
      const { controls, options } = await this.host.listDraftControls(
        this.buildDraftAgentSessionConfig(msg.draftConfig),
      );
      this.host.emit({
        type: "provider.controls.list.response",
        payload: { provider, controls, options, error: null, fetchedAt, requestId: msg.requestId },
      });
    } catch (error) {
      this.logger.error(
        { err: error, provider, draftConfig: msg.draftConfig },
        `Failed to list controls for ${provider}`,
      );
      this.host.emit({
        type: "provider.controls.list.response",
        payload: { provider, error: getErrorMessage(error), fetchedAt, requestId: msg.requestId },
      });
    }
  }

  // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Answered from controls.
  async handleListProviderFeaturesRequest(
    msg: Extract<SessionInboundMessage, { type: "list_provider_features_request" }>,
  ): Promise<void> {
    const fetchedAt = new Date().toISOString();
    try {
      const { controls, options } = await this.host.listDraftControls(
        this.buildDraftAgentSessionConfig(msg.draftConfig),
      );
      this.host.emit({
        type: "list_provider_features_response",
        payload: {
          provider: msg.draftConfig.provider,
          features: featuresFromControls({ controls, options }),
          error: null,
          fetchedAt,
          requestId: msg.requestId,
        },
      });
    } catch (error) {
      this.logger.error(
        { err: error, provider: msg.draftConfig.provider, draftConfig: msg.draftConfig },
        `Failed to list features for ${msg.draftConfig.provider}`,
      );
      this.host.emit({
        type: "list_provider_features_response",
        payload: {
          provider: msg.draftConfig.provider,
          error: getErrorMessage(error),
          fetchedAt,
          requestId: msg.requestId,
        },
      });
    }
  }

  async handleListAvailableProvidersRequest(
    msg: Extract<SessionInboundMessage, { type: "list_available_providers_request" }>,
  ): Promise<void> {
    const fetchedAt = new Date().toISOString();
    try {
      const providers = (await this.host.listProviderAvailability()).filter((provider) =>
        this.host.isProviderVisibleToClient(provider.provider),
      );
      this.host.emit({
        type: "list_available_providers_response",
        payload: {
          providers,
          error: null,
          fetchedAt,
          requestId: msg.requestId,
        },
      });
    } catch (error) {
      this.logger.error({ err: error }, "Failed to list provider availability");
      this.host.emit({
        type: "list_available_providers_response",
        payload: {
          providers: [],
          error: getErrorMessage(error),
          fetchedAt,
          requestId: msg.requestId,
        },
      });
    }
  }

  async handleGetProvidersSnapshotRequest(
    msg: Extract<SessionInboundMessage, { type: "get_providers_snapshot_request" }>,
  ): Promise<void> {
    const cwd = msg.cwd?.trim() ? resolveSnapshotCwd(expandTilde(msg.cwd)) : undefined;
    const snapshot = this.visibleSnapshot(this.providerSnapshotManager.getSnapshot(cwd));
    this.host.emit({
      type: "get_providers_snapshot_response",
      payload: {
        ...this.snapshotPayload(snapshot, msg),
        requestId: msg.requestId,
      },
    });
  }

  async handleRefreshProvidersSnapshotRequest(
    msg: Extract<SessionInboundMessage, { type: "refresh_providers_snapshot_request" }>,
  ): Promise<void> {
    if (msg.providers && msg.providers.length > 0) {
      for (const provider of msg.providers) {
        this.host.invalidateProviderAvailability?.(provider);
      }
    } else {
      this.host.invalidateProviderAvailability?.();
    }
    if (msg.cwd) {
      await this.providerSnapshotManager.refreshSnapshotForCwd({
        cwd: expandTilde(msg.cwd),
        providers: msg.providers,
      });
    } else {
      await this.providerSnapshotManager.refreshSettingsSnapshot({
        providers: msg.providers,
      });
    }
    this.host.emit({
      type: "refresh_providers_snapshot_response",
      payload: {
        acknowledged: true,
        requestId: msg.requestId,
      },
    });
  }

  async handleProviderDiagnosticRequest(
    msg: Extract<SessionInboundMessage, { type: "provider_diagnostic_request" }>,
  ): Promise<void> {
    try {
      const { diagnostic } = await this.providerSnapshotManager.getProviderDiagnostic(msg.provider);
      this.host.emit({
        type: "provider_diagnostic_response",
        payload: {
          provider: msg.provider,
          diagnostic,
          requestId: msg.requestId,
        },
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        { err, provider: msg.provider },
        `Failed to get provider diagnostic for ${msg.provider}`,
      );
      this.host.emit({
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          error: `Failed to get provider diagnostic: ${err.message}`,
          code: "provider_diagnostic_failed",
        },
      });
    }
  }

  async handleInspectProviderInstallationRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.installation.inspect.request" }>,
  ): Promise<void> {
    const response = { provider: msg.provider, requestId: msg.requestId };
    try {
      if (msg.refresh) {
        this.host.invalidateProviderAvailability?.(msg.provider);
      }
      const installation = await this.providerSnapshotManager.installations.inspect(msg.provider, {
        refresh: msg.refresh,
      });
      this.host.emit({
        type: "provider.installation.inspect.response",
        payload: { ...response, installation, error: null },
      });
    } catch (error) {
      this.host.emit({
        type: "provider.installation.inspect.response",
        payload: {
          ...response,
          installation: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  async handleUpdateProviderRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.installation.update.request" }>,
  ): Promise<void> {
    const response = { provider: msg.provider, requestId: msg.requestId };
    try {
      this.host.invalidateProviderAvailability?.(msg.provider);
      const update = this.providerSnapshotManager.installations.update(msg.provider);
      this.host.emit({
        type: "provider.installation.update.response",
        payload: { ...response, update, error: null },
      });
    } catch (error) {
      this.host.emit({
        type: "provider.installation.update.response",
        payload: {
          ...response,
          update: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  async handleProviderLoginStartRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.login.start.request" }>,
  ): Promise<void> {
    const response = { provider: msg.provider, requestId: msg.requestId };
    if (!this.host.allowsProviderLogin()) {
      this.host.emit({
        type: "provider.login.start.response",
        payload: { ...response, login: null, error: PROVIDER_LOGIN_FORBIDDEN },
      });
      return;
    }
    try {
      const login = await this.providerSnapshotManager.logins.start(
        msg.provider,
        this.host.sessionId,
      );
      this.host.emit({
        type: "provider.login.start.response",
        payload: { ...response, login, error: null },
      });
    } catch (error) {
      this.host.emit({
        type: "provider.login.start.response",
        payload: {
          ...response,
          login: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  async handleProviderLoginCompleteRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.login.complete.request" }>,
  ): Promise<void> {
    const response = { loginId: msg.loginId, requestId: msg.requestId };
    if (!this.host.allowsProviderLogin()) {
      this.host.emit({
        type: "provider.login.complete.response",
        payload: { ...response, loggedIn: false, error: PROVIDER_LOGIN_FORBIDDEN },
      });
      return;
    }
    const result = await this.providerSnapshotManager.logins.complete(
      msg.loginId,
      this.host.sessionId,
      msg.code,
    );
    this.host.emit({
      type: "provider.login.complete.response",
      payload: { ...response, ...result },
    });
  }

  handleProviderLoginCancelRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.login.cancel.request" }>,
  ): void {
    const canceled =
      this.host.allowsProviderLogin() &&
      this.providerSnapshotManager.logins.cancel(msg.loginId, this.host.sessionId);
    this.host.emit({
      type: "provider.login.cancel.response",
      payload: { loginId: msg.loginId, canceled, requestId: msg.requestId },
    });
  }

  async handleCheckProviderUpdatesRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.installation.check_updates.request" }>,
  ): Promise<void> {
    const response = { provider: msg.provider, requestId: msg.requestId };
    try {
      const updateCheck = await this.providerSnapshotManager.installations.checkForUpdates(
        msg.provider,
        { refresh: msg.refresh },
      );
      this.host.emit({
        type: "provider.installation.check_updates.response",
        payload: { ...response, updateCheck, error: null },
      });
    } catch (error) {
      this.host.emit({
        type: "provider.installation.check_updates.response",
        payload: {
          ...response,
          updateCheck: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
}

function resolveCatalogRequestCwd(cwd?: string | null): string | undefined {
  const trimmed = cwd?.trim();
  return trimmed ? expandTilde(trimmed) : undefined;
}
