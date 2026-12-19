import type { ProviderInput, ProviderSessionSummary } from "@getpaseo/plugin/server/provider";
import type { FreehandServerClient } from "./client.js";
import { stateResponseSchema } from "./wire.js";

function toIsoTimestamp(value: number | string | null | undefined): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

export async function listFreehandSessions(
  client: FreehandServerClient,
  input: Extract<ProviderInput, { type: "sessions" }>,
  signal?: AbortSignal,
): Promise<ProviderSessionSummary[]> {
  const state = await client.get("/api/state", stateResponseSchema, signal);
  const query = input.query?.trim().toLowerCase();
  const summaries: ProviderSessionSummary[] = [];

  for (const entry of state.sessions) {
    if (entry.archived) continue;
    const cwd = entry.cwd ?? entry.project;
    if (!cwd) continue;
    if (input.cwd && cwd !== input.cwd) continue;
    const title = entry.title?.trim() || undefined;
    if (
      query &&
      !(title ?? "").toLowerCase().includes(query) &&
      !entry.id.toLowerCase().includes(query)
    ) {
      continue;
    }

    summaries.push({
      cwd,
      title,
      updatedAt: toIsoTimestamp(entry.updated ?? entry.asked),
      persistence: {
        version: 1,
        data: {
          sessionId: entry.id,
          ...(entry.model ? { model: entry.model } : {}),
        },
      },
    });

    if (input.limit && summaries.length >= input.limit) {
      break;
    }
  }

  return summaries;
}
