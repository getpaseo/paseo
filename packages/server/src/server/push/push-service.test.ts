import pino from "pino";
import { describe, expect, test } from "vitest";

import { PushService } from "./push-service.js";

interface FakeExpoOptions {
  projectsByToken?: Record<string, string>;
  errorCodeByToken?: Record<string, string>;
  httpStatusByToken?: Record<string, number>;
  networkErrorTokens?: string[];
}

function createFakeExpoServer(options: FakeExpoOptions = {}) {
  const requests: Record<string, unknown>[][] = [];
  const deliveredTokens: string[] = [];

  const sendRequest: typeof fetch = async (_url, init) => {
    const messages = JSON.parse(String(init?.body)) as Record<string, unknown>[];
    requests.push(messages);

    const tokens = messages.map((message) => String(message.to));
    const projects = new Set(tokens.map((token) => options.projectsByToken?.[token] ?? "default"));
    if (projects.size > 1) {
      return new Response(
        JSON.stringify({
          errors: [
            {
              code: "PUSH_TOO_MANY_EXPERIENCE_IDS",
              message:
                "All push notification messages in the same request must be for the same project",
            },
          ],
        }),
        { status: 400, statusText: "Bad Request" },
      );
    }

    const failedToken = tokens.find((token) => options.networkErrorTokens?.includes(token));
    if (failedToken) {
      throw new Error(`network error for ${failedToken}`);
    }

    const statusToken = tokens.find((token) => options.httpStatusByToken?.[token] !== undefined);
    if (statusToken) {
      const status = options.httpStatusByToken?.[statusToken] ?? 500;
      return new Response("upstream error", { status, statusText: "Upstream Error" });
    }

    const data = tokens.map((token) => {
      const errorCode = options.errorCodeByToken?.[token];
      if (errorCode) {
        return { status: "error", message: errorCode, details: { error: errorCode } };
      }
      deliveredTokens.push(token);
      return { status: "ok", id: `ticket-${token}` };
    });

    return new Response(JSON.stringify({ data }));
  };

  return { requests, deliveredTokens, sendRequest };
}

function sortByToken(messages: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...messages].sort((a, b) => String(a.to).localeCompare(String(b.to)));
}

function createService(options: {
  sendRequest: typeof fetch;
  revokeToken?: (token: string) => void;
}) {
  return new PushService({
    logger: pino({ level: "silent" }),
    revokeToken: options.revokeToken ?? (() => undefined),
    sendRequest: options.sendRequest,
  });
}

describe("PushService", () => {
  test("sends one high-priority request per device", async () => {
    const expo = createFakeExpoServer();
    const service = createService({ sendRequest: expo.sendRequest });
    const tokens = [
      "ExponentPushToken[device-0]",
      "ExponentPushToken[device-1]",
      "ExponentPushToken[device-2]",
    ];

    await service.sendPush(tokens, {
      title: "Agent finished",
      body: "Done",
      data: { agentId: "agent" },
    });

    expect(expo.requests.map((batch) => batch.length)).toEqual([1, 1, 1]);
    expect(sortByToken(expo.requests.flat())).toEqual(
      sortByToken(
        tokens.map((token) => ({
          to: token,
          priority: "high",
          title: "Agent finished",
          body: "Done",
          data: { agentId: "agent" },
          sound: "default",
        })),
      ),
    );
  });

  test("delivers independently when devices belong to different Expo projects", async () => {
    const officialIos = "ExponentPushToken[official-ios]";
    const forkAndroid = "ExponentPushToken[fork-android]";
    const officialAndroid = "ExponentPushToken[official-android]";
    const revoked: string[] = [];
    const expo = createFakeExpoServer({
      projectsByToken: {
        [officialIos]: "@paseo/app",
        [forkAndroid]: "@fork/app",
        [officialAndroid]: "@paseo/app",
      },
    });
    const service = createService({
      sendRequest: expo.sendRequest,
      revokeToken: (token) => revoked.push(token),
    });

    await service.sendPush([officialIos, forkAndroid, officialAndroid], {
      title: "Agent finished",
      body: "Done",
    });

    expect(expo.requests.map((batch) => batch.length)).toEqual([1, 1, 1]);
    expect([...expo.deliveredTokens].sort()).toEqual(
      [officialIos, forkAndroid, officialAndroid].sort(),
    );
    expect(revoked).toEqual([]);
  });

  test("delivers to remaining devices when one device request fails", async () => {
    const httpFail = "ExponentPushToken[http-fail]";
    const netFail = "ExponentPushToken[net-fail]";
    const healthy = "ExponentPushToken[healthy]";
    const revoked: string[] = [];
    const expo = createFakeExpoServer({
      httpStatusByToken: { [httpFail]: 500 },
      networkErrorTokens: [netFail],
    });
    const service = createService({
      sendRequest: expo.sendRequest,
      revokeToken: (token) => revoked.push(token),
    });

    await service.sendPush([httpFail, netFail, healthy], {
      title: "Agent finished",
      body: "Done",
    });

    expect(expo.deliveredTokens).toEqual([healthy]);
    expect(revoked).toEqual([]);
  });

  test("prunes DeviceNotRegistered tokens while still delivering to healthy devices", async () => {
    const stale = "ExponentPushToken[stale]";
    const healthy = "ExponentPushToken[healthy]";
    const revoked: string[] = [];
    const expo = createFakeExpoServer({
      projectsByToken: {
        [stale]: "@paseo/app",
        [healthy]: "@fork/app",
      },
      errorCodeByToken: {
        [stale]: "DeviceNotRegistered",
      },
    });
    const service = createService({
      sendRequest: expo.sendRequest,
      revokeToken: (token) => revoked.push(token),
    });

    await service.sendPush([stale, healthy], {
      title: "Agent finished",
      body: "Done",
    });

    expect(revoked).toEqual([stale]);
    expect(expo.deliveredTokens).toEqual([healthy]);
  });
});
