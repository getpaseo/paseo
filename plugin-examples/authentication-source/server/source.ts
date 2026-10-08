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
          { type: "open_url", url: "https://example.com", label: "Example website (no sign-in)" },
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
