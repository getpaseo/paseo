import { z } from "zod";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { consume } from "./shared/contract.js";
export default function contribute(server: PluginServerContext) {
  let changes = 0;
  let startup = "pending";
  void server.authentication
    .acquire({
      sourceId: "synthetic-auth",
      credential: {
        id: "synthetic.example-key.v1",
        schema: z.object({ key: z.string(), displayName: z.string() }),
      },
    })
    .then((result) => {
      startup = result.status;
      return undefined;
    });
  let retained: { key: string; displayName: string } | undefined;
  const cleanup = server.authentication.onChanged("synthetic-auth", () => {
    changes++;
  });
  server.handle(
    consume,
    async ({ sourceId, mismatch, forceRefresh, retain, snapshot, initialization }) => {
      if (initialization) return { status: startup, changes };
      if (snapshot && retained) return { status: "available", name: retained.displayName, changes };
      if (mismatch === "schema") {
        const result = await server.authentication.acquire({
          sourceId: sourceId ?? "synthetic-auth",
          credential: {
            id: "synthetic.example-key.v1",
            schema: z.object({ unexpected: z.string() }),
          },
        });
        return { status: result.status, changes };
      }
      const result = await server.authentication.acquire({
        sourceId: sourceId ?? "synthetic-auth",
        forceRefresh,
        credential: {
          id: mismatch === "id" ? "wrong-format" : "synthetic.example-key.v1",
          schema: z.object({ key: z.string(), displayName: z.string() }),
        },
      });
      if (retain && result.status === "available") retained = result.value;
      return {
        status: result.status,
        name: result.status === "available" ? result.value.displayName : undefined,
        changes,
      };
    },
  );
  const credential = {
    id: "synthetic.example-key.v1",
    schema: z.object({ key: z.string(), displayName: z.string() }),
  };
  server.registerProvider({
    id: "linked-auth-fixture",
    label: "Linked authentication fixture",
    command: ["node"],
    authentication: { sourceId: "synthetic-auth", credentialType: credential.id },
    async status({ launch }) {
      if (launch?.env.SYNTHETIC_AUTH_OVERRIDE === "1") return { available: true };
      const result = await server.authentication.acquire({
        sourceId: "synthetic-auth",
        credential,
      });
      return result.status === "available"
        ? { available: true }
        : { available: false, diagnostic: "Sign in to the synthetic source" };
    },
    async connect({ launch }) {
      let listener: ((event: ProviderEvent) => void) | undefined;
      return {
        version: 1,
        capabilities: [],
        onEvent(next) {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        async send(input) {
          if (input.type !== "catalog") return;
          const configured = launch?.env.SYNTHETIC_AUTH_OVERRIDE === "1";
          const models = [];
          if (configured)
            models.push({ id: "configured", label: "Configured model", isDefault: true });
          else {
            const result = await server.authentication.acquire({
              sourceId: "synthetic-auth",
              credential,
            });
            if (result.status === "available")
              models.push({
                id: result.value.displayName,
                label: result.value.displayName,
                isDefault: true,
              });
          }
          listener?.({
            type: "catalog",
            requestId: input.requestId,
            catalog: {
              modes: [],
              models,
            },
          });
        },
        async close() {},
      };
    },
  });
  server.registerProvider({
    id: "linked-login-only-fixture",
    label: "Linked login-only fixture",
    command: ["node"],
    catalogRefresh: "on_demand",
    authentication: { sourceId: "synthetic-login-only" },
    async status() {
      return { available: true };
    },
    async connect() {
      let listener: ((event: ProviderEvent) => void) | undefined;
      let catalogCount = 0;
      return {
        version: 1,
        capabilities: [],
        onEvent(next) {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        async send(input) {
          if (input.type !== "catalog") return;
          catalogCount++;
          listener?.({
            type: "catalog",
            requestId: input.requestId,
            catalog: {
              modes: [],
              models: [
                {
                  id: `login-only-model-${catalogCount}`,
                  label: `Login-only model ${catalogCount}`,
                  isDefault: true,
                },
              ],
            },
          });
        },
        async close() {},
      };
    },
  });
  server.registerProvider({
    id: "linked-sibling-fixture",
    label: "Linked sibling fixture",
    command: ["node"],
    catalogRefresh: "on_demand",
    authentication: { sourceId: "synthetic-sibling" },
    async status() {
      return { available: true };
    },
    async connect() {
      let listener: ((event: ProviderEvent) => void) | undefined;
      let catalogCount = 0;
      return {
        version: 1,
        capabilities: [],
        onEvent(next) {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        async send(input) {
          if (input.type !== "catalog") return;
          catalogCount++;
          listener?.({
            type: "catalog",
            requestId: input.requestId,
            catalog: {
              modes: [],
              models: [
                {
                  id: `sibling-model-${catalogCount}`,
                  label: `Sibling model ${catalogCount}`,
                  isDefault: true,
                },
              ],
            },
          });
        },
        async close() {},
      };
    },
  });
  return cleanup;
}
