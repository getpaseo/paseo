import { z } from "zod";
import type { AuthenticationSource } from "@getpaseo/plugin/server";

/** Synthetic, memory-only credentials. No vendor login or network exchange. */
export function createSyntheticSource(): AuthenticationSource<{
  key: string;
  displayName: string;
}> {
  let rejected = false;
  let login: { key: string; displayName: string } | undefined;
  return {
    id: "synthetic-auth",
    label: "Synthetic demonstration",
    credential: {
      id: "synthetic.example-key.v1",
      schema: z.object({ key: z.string(), displayName: z.string() }),
    },
    methods: [{ id: "demonstrate", label: "Try synthetic sign-in" }],
    async status() {
      if (rejected) return { status: "sign_in_required", reason: "rejected" };
      if (login) return { status: "connected", accountLabel: login.displayName };
      return { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(_method, flow) {
      const displayName = await flow.requestInput({
        message: "Synthetic demonstration: no real account is used.",
        actions: [
          ...(flow.isLocalClient
            ? [
                {
                  type: "open_url" as const,
                  url: "https://example.com",
                  label: "Example website (no sign-in)",
                },
              ]
            : [
                {
                  type: "copy_command" as const,
                  // A command from the vendor's own tool. `paseo auth login` would start a second
                  // attempt on this source while this one waits, and the daemon rejects it as busy.
                  command: "synthetic-vendor login",
                  label: "Copy vendor login command",
                },
              ]),
          {
            type: "show_code",
            code: "SYNTHETIC",
            instruction: "This is a demonstration code, not a vendor challenge.",
          },
        ],
        input: { label: "Display name", secret: false },
      });
      const key = await flow.requestInput({
        message: "Enter any synthetic secret. Do not enter a real credential.",
        actions: [],
        input: { label: "Synthetic secret", secret: true },
      });
      await flow.commit(async () => {
        login = { key, displayName };
        rejected = false;
      });
    },
    async acquire({ forceRefresh }) {
      if (forceRefresh) rejected = true;
      if (rejected) return { status: "sign_in_required", reason: "rejected" };
      return login
        ? { status: "available", value: { ...login } }
        : { status: "sign_in_required", reason: "missing" };
    },
    async disconnect() {
      login = undefined;
      rejected = false;
    },
  };
}

/**
 * Login-only source (no vended `credential` or `acquire()`).
 * Demonstrates `credentialBindingKey`, `copy_command`, `isLocalClient`, and `env_override` status.
 */
export function createLoginOnlySource(): AuthenticationSource {
  let accountLabel: string | undefined;
  return {
    id: "synthetic-login-only",
    label: "Synthetic login-only source",
    credentialBindingKey: "synthetic:default",
    methods: [{ id: "command", label: "Interactive command login" }],
    async status() {
      const envOverride = process.env.SYNTHETIC_DEMO_TOKEN;
      if (envOverride) {
        return {
          status: "connected",
          via: "env_override",
          envKey: "SYNTHETIC_DEMO_TOKEN",
        };
      }
      if (accountLabel) {
        return {
          status: "connected",
          via: "login",
          accountLabel,
        };
      }
      return { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(_method, flow) {
      const label = await flow.requestInput({
        message: flow.isLocalClient
          ? "Local client detected. Confirm synthetic session label:"
          : "Remote or headless client detected. Copy and run on the host or enter label:",
        actions: [
          {
            type: "copy_command",
            // A command from the vendor's own tool, not `paseo auth login`, which would start a
            // second attempt on this source while this one waits.
            command: "synthetic-vendor login",
            label: "Copy vendor login command",
          },
        ],
        input: { label: "Session label", secret: false },
      });
      await flow.commit(async () => {
        accountLabel = label;
      });
    },
    async disconnect() {
      accountLabel = undefined;
    },
  };
}
