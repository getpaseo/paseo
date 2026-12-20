import { z } from "zod";
import { AuthenticationError } from "@getpaseo/plugin/server/authentication";
import type { PluginServerContext, AuthenticationSource } from "@getpaseo/plugin/server";
import { control } from "../shared/control.js";
export function registerSource(server: PluginServerContext) {
  let browserUrl = "https://example.com/SECRET_CHALLENGE";
  let login: { key: string; displayName: string } | undefined;
  let expiresAt: string | undefined;
  let rejected = false;
  let saved = 0,
    renewals = 0;
  let network = false,
    revokeFail = false,
    renewable = false;
  let release: (() => void) | undefined;
  let renewing: Promise<void> | undefined;
  // Acquisitions currently waiting on a renewal, and the most that shared one renewal.
  let awaitingRenewal = 0,
    renewalJoined = 0;
  // A renewal holds until a second acquisition joins it, so a test cannot pass by the
  // second request arriving after the first renewal already finished.
  let acquisitionsOverlapped: (() => void) | undefined;
  function holdUntilAcquisitionsOverlap() {
    return new Promise<void>((resolve) => {
      const giveUp = setTimeout(resolve, 5_000);
      acquisitionsOverlapped = () => {
        clearTimeout(giveUp);
        resolve();
      };
    }).then(() => {
      renewalJoined = Math.max(renewalJoined, awaitingRenewal);
      return undefined;
    });
  }
  let sharedLoginOnlyAccount: string | undefined;
  let envOverrideActive = false;
  let envOverrideKey: string | undefined;
  let releaseSibling: (() => void) | undefined;
  const source: AuthenticationSource<{ key: string; displayName: string }> = {
    id: "synthetic-auth",
    label: "Test synthetic source",
    credential: {
      id: "synthetic.example-key.v1",
      schema: z.object({ key: z.string(), displayName: z.string() }),
    },
    methods: [
      "sequential",
      "browser",
      "staged",
      "expired",
      "late",
      "failed-save",
      "automatic",
      "fallback",
      "safe-policy",
      "raw-error",
    ].map((id) => ({
      id,
      label: id,
    })),
    async status() {
      if (network) throw new Error("SECRET_NETWORK_ERROR");
      if (rejected) return { status: "sign_in_required", reason: "rejected" };
      if (login) return { status: "connected", accountLabel: login.displayName, expiresAt };
      return { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(method, flow) {
      if (method === "safe-policy") throw new AuthenticationError("Team policy forbids API keys.");
      if (method === "raw-error") throw new Error("SECRET_RAW_AUTHENTICATION_ERROR");
      if (method === "browser") {
        flow.publish({
          message: "Approve browser sign-in",
          actions: [
            { type: "open_url", url: browserUrl, label: "Browser" },
            { type: "show_code", code: "SECRET_CODE", instruction: "Compare code" },
          ],
        });
        await new Promise<void>((resolve) => {
          const finish = () => {
            flow.signal.removeEventListener("abort", finish);
            resolve();
          };
          release = finish;
          flow.signal.addEventListener("abort", finish, { once: true });
          if (flow.signal.aborted) finish();
        });
        if (flow.signal.aborted) return;
        await flow.commit(async () => {
          login = { key: "BROWSER_STORED_SECRET", displayName: "Browser account" };
          saved++;
        });
        return;
      }
      const first = {
        message: "Test browser and code",
        actions: [
          {
            type: "open_url" as const,
            url: browserUrl,
            label: "Browser",
          },
          { type: "show_code" as const, code: "SECRET_CODE", instruction: "Compare code" },
        ],
        input: { label: "Name", secret: false },
      };
      if (method === "expired")
        await flow.requestInput({ ...first, expiresAt: new Date(Date.now() - 1).toISOString() });
      let displayName: string;
      if (method === "automatic" || method === "fallback") {
        const fallback = flow.requestInput(first);
        void fallback.catch(() => {});
        if (method === "fallback")
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        displayName = "Automatic";
        flow.publish({ message: "Automatically verified", actions: [] });
      } else displayName = await flow.requestInput(first);
      const key = await flow.requestInput({
        message: "Key",
        actions: [],
        input: { label: "Key", secret: true },
      });
      if (method === "staged") {
        flow.publish({ message: "Staged", actions: [] });
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      await flow.commit(async () => {
        if (method === "late")
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        if (method === "failed-save") throw new Error("SECRET_SAVE_ERROR");
        login = { key, displayName };
        rejected = false;
        saved++;
        expiresAt = undefined;
      });
    },
    async acquire({ forceRefresh }) {
      if (network) return { status: "error", message: "Network unavailable" };
      if (!login) return { status: "sign_in_required", reason: "missing" };
      const expired = expiresAt && Date.parse(expiresAt) <= Date.now();
      if (forceRefresh || expired || rejected) {
        if (!renewable) {
          rejected ||= forceRefresh;
          return {
            status: "sign_in_required",
            reason: forceRefresh || rejected ? "rejected" : "expired",
          };
        }
        awaitingRenewal++;
        if (awaitingRenewal >= 2) acquisitionsOverlapped?.();
        renewing ??= holdUntilAcquisitionsOverlap()
          .then(() => {
            renewals++;
            rejected = false;
            login = { ...login!, key: `renewed-${renewals}` };
            expiresAt = new Date(Date.now() + 60_000).toISOString();
            return undefined;
          })
          .finally(() => {
            renewing = undefined;
          });
        try {
          await renewing;
        } finally {
          awaitingRenewal--;
        }
      }
      return { status: "available", value: { ...login }, expiresAt };
    },
    async disconnect() {
      login = undefined;
      rejected = false;
      expiresAt = undefined;
    },
    async revoke() {
      if (revokeFail) throw new Error("SECRET_REVOKE_ERROR");
    },
  };
  const registration = server.registerAuthenticationSource(source);
  const loginOnlySource: AuthenticationSource = {
    id: "synthetic-login-only",
    label: "Test login-only source",
    credentialBindingKey: "shared-binding",
    methods: [
      { id: "command", label: "Command login" },
      { id: "staged", label: "Staged login" },
    ],
    async status() {
      if (envOverrideActive) {
        return {
          status: "connected",
          via: "env_override",
          ...(envOverrideKey ? { envKey: envOverrideKey } : {}),
        };
      }
      if (sharedLoginOnlyAccount) {
        return { status: "connected", via: "login", accountLabel: sharedLoginOnlyAccount };
      }
      return { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(method, flow) {
      const label = await flow.requestInput({
        message: flow.isLocalClient
          ? "Local sign-in with copyable command"
          : "Headless sign-in with copyable command",
        actions: [
          {
            type: "copy_command",
            command: `paseo auth login synthetic-login-only --method ${method}`,
            label: "Copy CLI command",
          },
          ...(flow.isLocalClient
            ? [
                {
                  type: "open_url" as const,
                  url: browserUrl,
                  label: "Open login page",
                },
              ]
            : []),
          {
            type: "show_code",
            code: flow.isLocalClient ? "LOCAL-CLIENT" : "REMOTE-CLIENT",
            instruction: "Locality diagnostic",
          },
        ],
        input: { label: "Account label", secret: false },
      });
      if (method === "staged") {
        flow.publish({ message: "Waiting for sibling lock release", actions: [] });
        await new Promise<void>((resolve) => {
          releaseSibling = resolve;
        });
      }
      await flow.commit(async () => {
        sharedLoginOnlyAccount = label;
        saved++;
      });
    },
    async disconnect() {
      sharedLoginOnlyAccount = undefined;
    },
  };
  const siblingSource: AuthenticationSource = {
    id: "synthetic-sibling",
    label: "Test sibling source",
    credentialBindingKey: "shared-binding",
    methods: [{ id: "command", label: "Sibling command login" }],
    async status() {
      if (envOverrideActive) {
        return {
          status: "connected",
          via: "env_override",
          ...(envOverrideKey ? { envKey: envOverrideKey } : {}),
        };
      }
      if (sharedLoginOnlyAccount) {
        return { status: "connected", via: "login", accountLabel: sharedLoginOnlyAccount };
      }
      return { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(_method, flow) {
      const label = await flow.requestInput({
        message: "Sibling sign-in",
        actions: [
          {
            type: "copy_command",
            command: "paseo auth login synthetic-sibling",
            label: "Copy sibling command",
          },
        ],
        input: { label: "Sibling label", secret: false },
      });
      await flow.commit(async () => {
        sharedLoginOnlyAccount = label;
        saved++;
      });
    },
    async disconnect() {
      sharedLoginOnlyAccount = undefined;
    },
  };
  const loginOnlyRegistration = server.registerAuthenticationSource(loginOnlySource);
  const siblingRegistration = server.registerAuthenticationSource(siblingSource);
  server.handle(control, async ({ operation, url }) => {
    if (operation === "browser-url" && url) browserUrl = url;
    if (operation === "change" && login) login = { ...login, displayName: "Changed" };
    if (operation === "expire") {
      rejected = false;
      expiresAt = new Date(Date.now() - 1000).toISOString();
    }
    if (operation === "network") network = true;
    if (operation === "normal") network = false;
    if (operation === "revoke-fail") revokeFail = true;
    if (operation === "revoke-ok") revokeFail = false;
    if (operation === "renewable") renewable = true;
    if (operation === "env-override") {
      envOverrideActive = true;
      envOverrideKey = "SYNTHETIC_DEMO_KEY";
    }
    if (operation === "env-override-no-key") {
      envOverrideActive = true;
      envOverrideKey = undefined;
    }
    if (operation === "env-override-clear") {
      envOverrideActive = false;
      envOverrideKey = undefined;
    }
    if (operation === "login-only-reset") {
      sharedLoginOnlyAccount = undefined;
      envOverrideActive = false;
      envOverrideKey = undefined;
    }
    if (operation === "release") {
      release?.();
      releaseSibling?.();
      releaseSibling = undefined;
      return { saved, renewals, renewalJoined };
    }
    if (operation !== "inspect") {
      registration.changed();
      loginOnlyRegistration.changed();
      siblingRegistration.changed();
    }
    return { saved, renewals, renewalJoined };
  });
}
