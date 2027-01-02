import type pino from "pino";

import type { AccessService } from "../../access/index.js";
import { SessionAuthorization } from "../../authorization/index.js";
import type { SessionOutboundMessage } from "../../messages.js";
import { resolvePluginActorAccount } from "../../plugins/access-audit.js";
import { runAccessAdmission } from "../../plugins/access-policy.js";
import type { PluginLifecycle } from "../../plugins/lifecycle/index.js";
import type { PushRegistration, PushSubscriptionAuth } from "../../push/index.js";
import { mayReceiveEvent, type SessionScopeResolver } from "../../session/session-scope-guard.js";

/** What access plugins decide, as far as a login with no connection is concerned. */
export interface AccessPlugins {
  /** Whether `access.admit.before` has to be asked before letting a login in. */
  needsAdmissionCheck(): boolean;
  checkAccessAdmitBefore?: PluginLifecycle["checkAccessAdmitBefore"];
  areAuthenticatorsInstalled(): Promise<boolean>;
}

export interface PushAuthorizerDeps {
  logger: pino.Logger;
  access: AccessService;
  /** Null while no plugins can run. */
  getAccessPlugins(): AccessPlugins | null;
  createScopeResolver(authorization: SessionAuthorization): SessionScopeResolver;
}

export interface PushAuthorizer {
  /** The phones whose login would be let in now and could then see `event`. */
  filterAllowed(
    phones: readonly PushRegistration[],
    event: SessionOutboundMessage,
  ): Promise<PushRegistration[]>;
}

type LiveCheck = () => boolean;

const DENY: LiveCheck = () => false;

/**
 * Judges a phone's stored login as if it signed in again. Plugins and the project list have to be
 * waited for, so each phone is prepared first and everything that can change meanwhile, such as a
 * password or an account, is checked for all phones together at the end.
 */
export function createPushAuthorizer(deps: PushAuthorizerDeps): PushAuthorizer {
  const { access, logger } = deps;

  const isLoginAlive = (auth: PushSubscriptionAuth): boolean =>
    access.stillAcceptsLogin(auth) &&
    access.refreshAdmission(admissionOf(auth)).kind === "admitted";

  /** Null when a plugin refuses the login. */
  const askPlugins = async (auth: PushSubscriptionAuth) => {
    const plugins = deps.getAccessPlugins();
    const admission = admissionOf(auth);
    // The host machine's own login is never put to plugins, so that it cannot be locked out.
    if (auth.authMethod === "local_credential" || !plugins?.needsAdmissionCheck()) {
      return admission;
    }
    const finalized = await runAccessAdmission({
      ...admission,
      transport: auth.transport,
      originTransport: auth.route === "relay" ? "relay" : "direct",
      sessionId: auth.sessionId,
      resumed: true,
      permissions:
        access.resolveAccount(auth.accountId, admission.permissionCeiling)?.permissions ?? [],
      checkAccessAdmitBefore: plugins.checkAccessAdmitBefore,
      resolveActorAccount: (accountId) => resolvePluginActorAccount(access, accountId),
      refresh: (params) => access.refreshAdmission(params),
    });
    if (finalized?.kind !== "admitted") return null;
    return {
      ...admission,
      permissionCeiling: finalized.permissionCeiling,
      scope: finalized.scope,
      expiresAt: finalized.expiresAt,
    };
  };

  const prepareLogin = async (
    auth: PushSubscriptionAuth,
    event: SessionOutboundMessage,
  ): Promise<LiveCheck> => {
    if (!isLoginAlive(auth)) return DENY;
    const admission = await askPlugins(auth);
    if (!admission) return DENY;
    const authorization = new SessionAuthorization([], admission.scope);
    const scope = deps.createScopeResolver(authorization);
    await scope.refresh();
    return () => {
      if (!access.stillAcceptsLogin(auth)) return false;
      const live = access.refreshAdmission(admission);
      if (live.kind === "rejected") return false;
      authorization.replacePermissions(live.permissions ?? []);
      // An event can be readable with less, by a Hub for its own agents. A phone shows the text.
      return authorization.allowsPermission("workspace.read") && mayReceiveEvent(event, scope);
    };
  };

  // COMPAT(unboundPushTokens): tokens stored before v0.23.0 do not say who registered them, so they
  // work only where it can have been nobody but the Owner. Phones register again when they connect.
  // Leases last 48 hours. Remove after 2027-07-01.
  const prepareUnbound = async (): Promise<LiveCheck> => {
    const plugins = deps.getAccessPlugins();
    if (await plugins?.areAuthenticatorsInstalled()) return DENY;
    return () => access.isOpenToOwnerAlone() && !plugins?.needsAdmissionCheck();
  };

  return {
    async filterAllowed(phones, event) {
      const checks = await Promise.all(
        phones.map(async ({ auth }) => {
          try {
            return await (auth ? prepareLogin(auth, event) : prepareUnbound());
          } catch (err) {
            logger.warn(
              { err, accountId: auth?.accountId },
              "Failed to authorize a push recipient",
            );
            return DENY;
          }
        }),
      );
      return phones.filter((_phone, index) => checks[index]());
    },
  };
}

function admissionOf(auth: PushSubscriptionAuth) {
  return {
    accountId: auth.accountId,
    credentialId: auth.credentialId,
    authMethod: auth.authMethod,
    permissionCeiling: auth.permissionCeiling ?? undefined,
    scope: auth.scope ?? undefined,
    expiresAt: auth.sessionExpiresAt === null ? undefined : Date.parse(auth.sessionExpiresAt),
    sessionMetadata: auth.sessionMetadata ?? undefined,
  };
}
