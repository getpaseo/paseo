import { z } from "zod";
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
  server.handle(consume, async ({ mismatch, forceRefresh, retain, snapshot, initialization }) => {
    if (initialization) return { status: startup, changes };
    if (snapshot && retained) return { status: "available", name: retained.displayName, changes };
    if (mismatch === "schema") {
      const result = await server.authentication.acquire({
        sourceId: "synthetic-auth",
        credential: {
          id: "synthetic.example-key.v1",
          schema: z.object({ unexpected: z.string() }),
        },
      });
      return { status: result.status, changes };
    }
    const result = await server.authentication.acquire({
      sourceId: "synthetic-auth",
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
  });
  return cleanup;
}
