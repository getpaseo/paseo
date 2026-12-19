import { describe, expect, test } from "vitest";
import {
  GetProvidersSnapshotRequestMessageSchema,
  GetProvidersSnapshotResponseMessageSchema,
  ProviderSnapshotEntrySchema,
  ProvidersSnapshotUpdateMessageSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

describe("provider snapshot message schemas", () => {
  test("defaults missing provider snapshot entry enabled state to true", () => {
    const parsed = ProviderSnapshotEntrySchema.parse({
      provider: "codex",
      status: "ready",
      label: "Codex",
    });

    expect(parsed.enabled).toBe(true);
  });

  test("keeps the input modalities a model reports", () => {
    const parsed = ProviderSnapshotEntrySchema.parse({
      provider: "codex",
      status: "ready",
      models: [
        {
          provider: "codex",
          id: "hears-audio",
          label: "Hears audio",
          inputModalities: ["text", "image", "audio"],
        },
        { provider: "codex", id: "unstated", label: "Unstated" },
      ],
    });

    expect(parsed.models?.map((model) => model.inputModalities)).toEqual([
      ["text", "image", "audio"],
      undefined,
    ]);
  });

  test("preserves disabled provider snapshot entries", () => {
    const parsed = ProviderSnapshotEntrySchema.parse({
      provider: "claude",
      status: "unavailable",
      enabled: false,
      label: "Claude",
    });

    expect(parsed.enabled).toBe(false);
  });

  test("preserves enabled provider snapshot entries", () => {
    const parsed = ProviderSnapshotEntrySchema.parse({
      provider: "opencode",
      status: "loading",
      enabled: true,
      label: "OpenCode",
    });

    expect(parsed.enabled).toBe(true);
  });

  test("preserves provider snapshot entry source", () => {
    const parsed = ProviderSnapshotEntrySchema.parse({
      provider: "gemini",
      status: "ready",
      enabled: true,
      source: "custom",
      label: "Gemini",
    });

    expect(parsed.source).toBe("custom");
  });

  test("keeps launch-wrap support and leaves it absent when not reported", () => {
    const entry = { provider: "codex", status: "loading", label: "Codex" };
    expect(ProviderSnapshotEntrySchema.parse({ ...entry, launchWrap: true }).launchWrap).toBe(true);
    expect(ProviderSnapshotEntrySchema.parse(entry)).not.toHaveProperty("launchWrap");
  });

  test("preserves optional extends and leaves it absent when omitted", () => {
    const entry = { provider: "claude-work", status: "loading", label: "Claude (Work)" };
    expect(ProviderSnapshotEntrySchema.parse({ ...entry, extends: "claude" }).extends).toBe(
      "claude",
    );
    expect(ProviderSnapshotEntrySchema.parse(entry)).not.toHaveProperty("extends");
  });

  test("defaults missing enabled state in providers snapshot response entries", () => {
    const parsed = GetProvidersSnapshotResponseMessageSchema.parse({
      type: "get_providers_snapshot_response",
      payload: {
        entries: [
          {
            provider: "codex",
            status: "ready",
            label: "Codex",
          },
          {
            provider: "claude",
            status: "unavailable",
            enabled: false,
            label: "Claude",
          },
        ],
        generatedAt: "2026-04-24T00:00:00.000Z",
        requestId: "req-providers",
      },
    });

    expect(parsed.payload.entries.map((entry) => entry.enabled)).toEqual([true, false]);
  });

  test("defaults missing enabled state in providers snapshot update entries", () => {
    const parsed = ProvidersSnapshotUpdateMessageSchema.parse({
      type: "providers_snapshot_update",
      payload: {
        cwd: "/tmp/repo",
        entries: [
          {
            provider: "codex",
            status: "ready",
            label: "Codex",
          },
        ],
        generatedAt: "2026-04-24T00:00:00.000Z",
      },
    });

    expect(parsed.payload.entries[0]?.enabled).toBe(true);
  });
});

test("accepts a bodyless announcement with separate discovery freshness", () => {
  const message = {
    type: "providers_snapshot_update",
    payload: {
      cwd: "/project",
      entries: [],
      snapshotHash: "content-hash",
      fetchedAt: { codex: "2026-09-06T12:00:00.000Z" },
      generatedAt: "2026-09-06T13:00:00.000Z",
    },
  };
  expect(ProvidersSnapshotUpdateMessageSchema.parse(message)).toEqual(message);
  const result = validateWSOutboundMessage({ type: "session", message });
  expect(result.success).toBe(true);
});

test("a snapshot request names held hashes, and stays valid for peers that never send them", () => {
  const legacy = {
    type: "get_providers_snapshot_request",
    cwd: "/project",
    ifNoneMatch: "directory-hash",
    requestId: "request-1",
  };
  const current = { ...legacy, knownHashes: ["directory-hash", "another-directory-hash"] };
  expect(GetProvidersSnapshotRequestMessageSchema.parse(legacy)).toEqual(legacy);
  expect(GetProvidersSnapshotRequestMessageSchema.parse(current)).toEqual(current);
  // A daemon from before knownHashes reads the request it always read.
  const BeforeKnownHashes = GetProvidersSnapshotRequestMessageSchema.omit({ knownHashes: true });
  expect(BeforeKnownHashes.parse(current)).toEqual(legacy);
});
