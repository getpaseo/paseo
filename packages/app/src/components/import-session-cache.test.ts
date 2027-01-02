import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { buildSessionsQueryKey, invalidateImportedSession } from "./import-session-cache";
import type { SessionsListing } from "./import-session-sheet-view-model";

const session = {
  providerId: "codex",
  providerLabel: "Codex",
  providerHandleId: "one",
  cwd: "/repo",
  title: null,
  firstPromptPreview: null,
  lastPromptPreview: null,
  lastActivityAt: "2026-04-30T10:00:00.000Z",
} as const;
const other = { ...session, providerHandleId: "two" };
const listing: SessionsListing = { response: { entries: [session, other] }, requestError: null };
const scope = { serverId: "host", cwd: "/repo", query: "", limit: 15, provider: "codex" };
const workspace = buildSessionsQueryKey(scope);

it("retires the imported row across scopes, searches and pages on the importing host", async () => {
  const client = new QueryClient();
  const affected = [
    workspace,
    buildSessionsQueryKey({ ...scope, cwd: null }),
    buildSessionsQueryKey({ ...scope, query: "one", limit: 30 }),
  ];
  const foreign = buildSessionsQueryKey({ ...scope, serverId: "other" });
  for (const key of [...affected, foreign]) client.setQueryData(key, listing);
  await invalidateImportedSession(client, scope.serverId, session);
  for (const key of affected) {
    expect(client.getQueryData<SessionsListing>(key)?.response?.entries).toEqual([other]);
    expect(client.getQueryData<SessionsListing>(key)?.response?.filteredAlreadyImportedCount).toBe(
      1,
    );
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  }
  expect(client.getQueryData(foreign)).toEqual(listing);
  expect(client.getQueryState(foreign)?.isInvalidated).toBe(false);
});

it("rechecks possible provider aliases without removing a different provider's matching handle", async () => {
  const client = new QueryClient();
  const alias = buildSessionsQueryKey({ ...scope, provider: "codex-alt" });
  const rows = [{ ...session, providerId: "codex-alt" }];
  client.setQueryData(alias, { response: { entries: rows }, requestError: null });
  await invalidateImportedSession(client, scope.serverId, session);
  expect(client.getQueryData<SessionsListing>(alias)?.response?.entries).toEqual(rows);
  expect(client.getQueryState(alias)?.isInvalidated).toBe(true);
});

it("retires a refresh already resolved but not yet published by the query client", async () => {
  const client = new QueryClient();
  client.setQueryData(workspace, listing);
  const refresh = Promise.withResolvers<SessionsListing>();
  const pending = client.fetchQuery({ queryKey: workspace, queryFn: () => refresh.promise });
  refresh.resolve(listing);
  await refresh.promise;
  await invalidateImportedSession(client, scope.serverId, session);
  await pending;
  expect(client.getQueryData<SessionsListing>(workspace)?.response?.entries).toEqual([other]);
  expect(client.getQueryState(workspace)?.isInvalidated).toBe(true);
});

it("ignores a pre-import refresh that finishes after two successful imports", async () => {
  const client = new QueryClient();
  client.setQueryData(workspace, listing);
  const refresh = Promise.withResolvers<SessionsListing>();
  const pending = client
    .fetchQuery({ queryKey: workspace, queryFn: () => refresh.promise })
    .catch(() => undefined);
  await Promise.all([
    invalidateImportedSession(client, scope.serverId, session),
    invalidateImportedSession(client, scope.serverId, other),
  ]);
  refresh.resolve(listing);
  await pending;
  expect(client.getQueryData<SessionsListing>(workspace)?.response?.entries).toEqual([]);
  expect(client.getQueryState(workspace)?.isInvalidated).toBe(true);
});

it.each([
  ["first load", undefined],
  ["refresh", listing],
  ["retry", { response: undefined, requestError: "offline" }],
] as const)("restarts an active %s in another workspace on the same host", async (_, cached) => {
  const client = new QueryClient();
  const key = buildSessionsQueryKey({ ...scope, cwd: "/other" });
  client.setQueryData(key, cached);
  const first = Promise.withResolvers<SessionsListing>();
  const fresh = { response: { entries: [] }, requestError: null };
  let calls = 0;
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => (++calls === 1 ? first.promise : fresh),
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    await invalidateImportedSession(client, scope.serverId, session);
    first.resolve(listing);
    expect(calls).toBe(2);
    await expect.poll(() => observer.getCurrentResult().data).toEqual(fresh);
  } finally {
    unsubscribe();
  }
});
