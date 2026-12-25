import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { summary } from "../shared/summary";
export function registerConsumer(server: PluginServerContext) {
  const credential = {
    id: "synthetic.example-key.v1",
    schema: z.object({ key: z.string(), displayName: z.string() }),
  };
  let changes = 0;
  const cleanup = server.authentication.onChanged("synthetic-auth", () => {
    changes++;
  });
  server.handle(summary, async ({ forceRefresh }) => {
    const result = await server.authentication.acquire({
      sourceId: "synthetic-auth",
      credential,
      forceRefresh,
    });
    // A real panel backend would use the key for a vendor request here. Return view data only.
    return {
      status: result.status,
      greeting: result.status === "available" ? `Hello, ${result.value.displayName}` : undefined,
      changes,
    };
  });
  server.registerProvider({
    id: "synthetic-auth-example",
    label: "Synthetic auth linkage example",
    authentication: { sourceId: "synthetic-auth", credentialType: credential.id },
    async status() {
      await server.authentication.acquire({ sourceId: "synthetic-auth", credential });
      return {
        available: false,
        diagnostic: "Demonstrates authentication linkage only; this is not an agent provider.",
      };
    },
    async connect() {
      throw new Error("The synthetic example does not run agents");
    },
  });
  server.registerProvider({
    id: "synthetic-login-only-example",
    label: "Synthetic login-only linkage example",
    authentication: { sourceId: "synthetic-login-only" },
    async status() {
      return {
        available: false,
        diagnostic:
          "Demonstrates login-only authentication linkage; this is not an agent provider.",
      };
    },
    async connect() {
      throw new Error("The synthetic example does not run agents");
    },
  });
  return cleanup;
}
