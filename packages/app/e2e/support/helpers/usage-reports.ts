import type { Page, WebSocketRoute } from "@playwright/test";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { daemonWsRoutePattern, wsRoutePatternForPort } from "./daemon-port";
import { parseWsJsonFrame } from "./ws-frames";

export interface UsageListRequest {
  forceRefresh: boolean;
  reportIds?: string[];
  agentId?: string;
}

export interface UsageReportsFixture {
  listRequests(): UsageListRequest[];
  waitForListRequests(count: number): Promise<void>;
  /** Waits until the app holds an active `status.usage_report_changed` subscription. */
  waitForUsageReportSubscription(): Promise<void>;
  /** Pushes a `status.usage_report_changed` update to every active app subscription. */
  pushReportUpdate(report: UsageReportEntry): void;
  /** Runs `action`, then waits until the app has received the agent's next usage scope. */
  untilUsageScopeChanges(agentId: string, action: () => Promise<unknown>): Promise<void>;
  /** Waits until all forwarded daemon RPCs and pings on the intercepted socket have settled. */
  waitForSettledTransport(): Promise<void>;
  /** Closes the host's connections and refuses new ones until `restore`. */
  drop(): Promise<void>;
  /** Resolves once the app has tried to connect again since `drop`, so it knows the host is away. */
  waitForBlockedConnection(): Promise<void>;
  restore(): void;
}

interface UsageReportsFixtureOptions {
  /**
   * Successive `usage.list_reports` responses; the last one repeats. `{ error }` fails that
   * request; a function builds the response from the request when it arrives (e.g. a fresh
   * `fetchedAt`, or a different answer to a forced refresh).
   */
  lists?: Array<UsageListResponse | ((request: UsageListRequest) => UsageListResponse)>;
  /**
   * False simulates a host with no usage reporting capability. A function is read each time the
   * app connects, so a reload can switch it.
   */
  usageSupported?: boolean | (() => boolean);
  usageSettingSupported?: boolean;
  /** Overrides `server_info.features.usageReportUpdates` when set. */
  usageReportUpdates?: boolean;
  /** Released hosts expose provider.usage.list with no source icons. */
  providerUsageListOnly?: boolean;
  /** The host daemon's port; defaults to the E2E daemon. */
  port?: number;
}

/**
 * A list of reports, a request error, or a stream: reports sent in order, where a promise holds
 * the rest of the stream and the response until it settles, like a slow source.
 */
export type UsageListResponse =
  | UsageReportEntry[]
  | { error: string }
  | { stream: Array<UsageReportEntry | Promise<unknown>> };

type WebSocketMessage = string | Buffer;

function parseJson(message: WebSocketMessage): unknown {
  return parseWsJsonFrame(message);
}

function getSessionMessage(message: WebSocketMessage): Record<string, unknown> | null {
  const envelope = parseJson(message) as { type?: unknown; message?: unknown } | null;
  if (!envelope || envelope.type !== "session" || typeof envelope.message !== "object") {
    return null;
  }
  return envelope.message as Record<string, unknown>;
}

function withUsageSupportFeature(
  message: WebSocketMessage,
  enabled: boolean,
  providerUsageListOnly: boolean,
  usageSettingSupported: boolean,
  usageReportUpdates?: boolean,
): string | null {
  const envelope = parseJson(message) as {
    type?: unknown;
    message?: { type?: unknown; payload?: Record<string, unknown> };
  } | null;
  const payload = envelope?.message?.payload;
  if (
    envelope?.type !== "session" ||
    envelope.message?.type !== "status" ||
    payload?.status !== "server_info"
  ) {
    return null;
  }
  const features =
    typeof payload.features === "object" && payload.features !== null ? payload.features : {};
  return JSON.stringify({
    ...envelope,
    message: {
      ...envelope.message,
      payload: {
        ...payload,
        features: {
          ...features,
          usageSetting: usageSettingSupported ? true : undefined,
          usageSources: enabled && !providerUsageListOnly,
          providerUsageList: enabled,
          ...(usageReportUpdates !== undefined ? { usageReportUpdates } : {}),
        },
      },
    },
  });
}

function agentUsageScope(message: WebSocketMessage): { agentId: string; key: string } | null {
  const envelope = parseJson(message) as {
    type?: unknown;
    message?: {
      type?: unknown;
      payload?: { kind?: unknown; agent?: { id?: unknown; usageScopeKey?: unknown } };
    };
  } | null;
  const agent = envelope?.message?.payload?.agent;
  if (
    envelope?.message?.type !== "agent_update" ||
    envelope.message.payload?.kind !== "upsert" ||
    typeof agent?.id !== "string" ||
    typeof agent.usageScopeKey !== "string"
  ) {
    return null;
  }
  return { agentId: agent.id, key: agent.usageScopeKey };
}

function pick<T>(values: T[], index: number): T {
  const value = values[Math.min(index, values.length - 1)];
  if (value === undefined) throw new Error("Usage fixture requires at least one response.");
  return value;
}

function createCounter() {
  let count = 0;
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  return {
    increment() {
      count += 1;
      for (const waiter of waiters.splice(0)) {
        if (count >= waiter.count) waiter.resolve();
        else waiters.push(waiter);
      }
    },
    waitFor(target: number): Promise<void> {
      if (count >= target) return Promise.resolve();
      return new Promise((resolve) => waiters.push({ count: target, resolve }));
    },
  };
}

function trackUsageReportSubscriptionMessage(
  request: Record<string, unknown> | null,
  pendingUsageSubRequestIds: Set<string>,
  usageReportSubscriptions: Map<string, { send: (payload: string) => void }>,
  socketSubIds: Set<string>,
): void {
  if (
    request?.type === "session.events.set_subscription.request" &&
    typeof request.requestId === "string" &&
    Array.isArray(request.events) &&
    request.events.includes("status.usage_report_changed")
  ) {
    pendingUsageSubRequestIds.add(request.requestId);
  }
  if (
    request?.type === "subscription.release.request" &&
    typeof request.subscriptionId === "string"
  ) {
    usageReportSubscriptions.delete(request.subscriptionId);
    socketSubIds.delete(request.subscriptionId);
  }
}

export async function installUsageReportsFixture(
  page: Page,
  options: UsageReportsFixtureOptions,
): Promise<UsageReportsFixture> {
  const listRequests: UsageListRequest[] = [];
  const listCounter = createCounter();
  const usageReportSubscriptions = new Map<string, { send: (payload: string) => void }>();
  const usageReportSubCounter = createCounter();
  const inFlightRequests = new Set<string>();
  const sockets = new Set<WebSocketRoute>();
  let dropped = false;
  let blocked = createCounter();
  let inFlightPings = 0;
  const settledWaiters = new Set<() => void>();
  const notifyIfSettled = () => {
    if (inFlightRequests.size > 0 || inFlightPings > 0) return;
    for (const resolve of settledWaiters) resolve();
    settledWaiters.clear();
  };
  const usageScopes = new Map<string, string>();
  const usageScopeChanges = new Map<string, ReturnType<typeof createCounter>>();
  const usageScopeCounts = new Map<string, number>();
  const usageScopeCounter = (agentId: string) => {
    const existing = usageScopeChanges.get(agentId);
    if (existing) return existing;
    const created = createCounter();
    usageScopeChanges.set(agentId, created);
    return created;
  };
  const usageSupported = options.usageSupported ?? true;
  const isUsageSupported = () =>
    typeof usageSupported === "function" ? usageSupported() : usageSupported;
  const providerUsageListOnly = options.providerUsageListOnly ?? false;
  const requestType = providerUsageListOnly
    ? "provider.usage.list.request"
    : "usage.list_reports.request";

  const route =
    options.port === undefined ? daemonWsRoutePattern() : wsRoutePatternForPort(`${options.port}`);
  await page.routeWebSocket(route, (ws) => {
    if (dropped) {
      blocked.increment();
      void ws.close({ code: 1008, reason: "Dropped by reconnect test." });
      return;
    }
    sockets.add(ws);
    const server = ws.connectToServer();
    const pendingUsageSubRequestIds = new Set<string>();
    const socketSubIds = new Set<string>();
    const socketRequestIds = new Set<string>();
    let socketPings = 0;

    ws.onClose(() => {
      sockets.delete(ws);
      for (const id of socketSubIds) usageReportSubscriptions.delete(id);
      socketSubIds.clear();
      for (const id of socketRequestIds) inFlightRequests.delete(id);
      socketRequestIds.clear();
      inFlightPings = Math.max(0, inFlightPings - socketPings);
      socketPings = 0;
      notifyIfSettled();
    });

    ws.onMessage((message) => {
      const envelope = parseJson(message) as { type?: unknown } | null;
      const request = getSessionMessage(message);
      const requestId = request?.requestId;
      trackUsageReportSubscriptionMessage(
        request,
        pendingUsageSubRequestIds,
        usageReportSubscriptions,
        socketSubIds,
      );
      if (request?.type === requestType && typeof requestId === "string") {
        const listRequest: UsageListRequest = {
          forceRefresh: request.forceRefresh === true,
          reportIds: Array.isArray(request.reportIds) ? (request.reportIds as string[]) : undefined,
          agentId: typeof request.agentId === "string" ? request.agentId : undefined,
        };
        listRequests.push(listRequest);
        const scripted = pick(options.lists ?? [[]], listRequests.length - 1);
        const response = typeof scripted === "function" ? scripted(listRequest) : scripted;
        if ("error" in response) {
          ws.send(
            JSON.stringify({
              type: "session",
              message: providerUsageListOnly
                ? {
                    type: "rpc_error",
                    payload: { requestId, requestType, error: response.error, code: "transport" },
                  }
                : {
                    type: "usage.list_reports.response",
                    payload: { requestId, error: response.error },
                  },
            }),
          );
          listCounter.increment();
          return;
        }
        const sendUpdate = (report: UsageReportEntry) =>
          ws.send(
            JSON.stringify({
              type: "session",
              message: { type: "usage.list_reports.update", payload: { requestId, report } },
            }),
          );
        if ("stream" in response) {
          void (async () => {
            for (const item of response.stream) {
              if (item instanceof Promise) await item;
              else sendUpdate(item);
            }
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "usage.list_reports.response",
                  payload: { requestId, error: null },
                },
              }),
            );
            listCounter.increment();
          })();
          return;
        }
        const ids = Array.isArray(request.reportIds) ? request.reportIds : null;
        const reports = ids ? response.filter((entry) => ids.includes(entry.id)) : response;
        if (!providerUsageListOnly) {
          for (const report of reports) sendUpdate(report);
        }
        const reply = providerUsageListOnly
          ? {
              type: "provider.usage.list.response",
              payload: {
                requestId,
                fetchedAt: new Date().toISOString(),
                providers: reports.map((entry) => ({
                  providerId: entry.sourceId,
                  displayName: entry.sourceLabel,
                  fetchedAt: entry.fetchedAt,
                  status: entry.report.status,
                  windows: entry.report.status === "available" ? entry.report.windows : [],
                  balances: entry.report.status === "available" ? entry.report.balances : undefined,
                  details: entry.report.status === "available" ? entry.report.details : undefined,
                  planLabel:
                    entry.report.status === "available" ? (entry.report.planLabel ?? null) : null,
                  error: entry.report.status === "error" ? entry.report.error : null,
                })),
              },
            }
          : { type: "usage.list_reports.response", payload: { requestId, error: null } };
        ws.send(JSON.stringify({ type: "session", message: reply }));
        listCounter.increment();
        return;
      }
      if (envelope?.type === "ping") {
        socketPings += 1;
        inFlightPings += 1;
      } else if (typeof requestId === "string") {
        socketRequestIds.add(requestId);
        inFlightRequests.add(requestId);
      }
      server.send(message);
    });

    server.onMessage((message) => {
      const envelope = parseJson(message) as { type?: unknown } | null;
      const sessionMessage = getSessionMessage(message);
      const responsePayload = sessionMessage?.payload as { requestId?: unknown } | undefined;
      const settleOutbound = () => {
        if (envelope?.type === "pong" && socketPings > 0) {
          socketPings -= 1;
          inFlightPings = Math.max(0, inFlightPings - 1);
          notifyIfSettled();
        } else if (
          typeof responsePayload?.requestId === "string" &&
          socketRequestIds.delete(responsePayload.requestId)
        ) {
          inFlightRequests.delete(responsePayload.requestId);
          notifyIfSettled();
        }
      };
      const subPayload =
        sessionMessage?.type === "session.events.set_subscription.response"
          ? (sessionMessage.payload as
              | { requestId?: unknown; subscriptionId?: unknown }
              | undefined)
          : undefined;
      if (
        typeof subPayload?.requestId === "string" &&
        pendingUsageSubRequestIds.delete(subPayload.requestId) &&
        typeof subPayload.subscriptionId === "string"
      ) {
        usageReportSubscriptions.set(subPayload.subscriptionId, {
          send: (payload) => ws.send(payload),
        });
        socketSubIds.add(subPayload.subscriptionId);
        ws.send(message);
        settleOutbound();
        usageReportSubCounter.increment();
        return;
      }
      const serverInfo =
        typeof message === "string"
          ? withUsageSupportFeature(
              message,
              isUsageSupported(),
              providerUsageListOnly,
              options.usageSettingSupported ?? true,
              options.usageReportUpdates,
            )
          : null;
      const scope = agentUsageScope(message);
      if (scope && usageScopes.get(scope.agentId) !== scope.key) {
        usageScopes.set(scope.agentId, scope.key);
        usageScopeCounts.set(scope.agentId, (usageScopeCounts.get(scope.agentId) ?? 0) + 1);
        // The app must hold the new scope before a test acts on it.
        ws.send(serverInfo ?? message);
        settleOutbound();
        usageScopeCounter(scope.agentId).increment();
        return;
      }
      ws.send(serverInfo ?? message);
      settleOutbound();
    });
  });

  return {
    drop: async () => {
      dropped = true;
      blocked = createCounter();
      usageReportSubscriptions.clear();
      const open = [...sockets];
      sockets.clear();
      await Promise.all(
        open.map((ws) => ws.close({ code: 1008, reason: "Dropped by reconnect test." })),
      );
    },
    waitForBlockedConnection: () => blocked.waitFor(1),
    restore: () => {
      dropped = false;
    },
    listRequests: () => [...listRequests],
    waitForListRequests: (count) => listCounter.waitFor(count),
    waitForUsageReportSubscription: () => usageReportSubCounter.waitFor(1),
    pushReportUpdate: (report) => {
      for (const [subscriptionId, target] of usageReportSubscriptions) {
        target.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "usage_report_changed",
                subscriptionId,
                report,
              },
            },
          }),
        );
      }
    },
    untilUsageScopeChanges: async (agentId, action) => {
      const next = (usageScopeCounts.get(agentId) ?? 0) + 1;
      await action();
      await usageScopeCounter(agentId).waitFor(next);
    },
    waitForSettledTransport: () =>
      inFlightRequests.size === 0 && inFlightPings === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            settledWaiters.add(resolve);
          }),
  };
}
