import type { CheckoutPrStatusResponse } from "@getpaseo/protocol/messages";
import type { Page } from "@playwright/test";
import { daemonWsRoutePattern } from "./daemon-port";
import { createWsFrameAssembler, parseWsJsonFrame, sendWsFrames } from "./ws-frames";

type PullRequestStatusPayload = CheckoutPrStatusResponse["payload"];
export type PullRequestFixture = NonNullable<PullRequestStatusPayload["status"]>;

interface SessionFrame {
  message?: {
    type?: string;
    cwd?: string;
    requestId?: string;
    prNumber?: number;
    payload?: { cwd?: string; prStatus?: PullRequestStatusPayload };
  };
}

export function buildPullRequest(overrides: Partial<PullRequestFixture> = {}): PullRequestFixture {
  return {
    forge: "github",
    number: 128,
    url: "https://github.com/acme/web/pull/128",
    title: "Add workspace search",
    state: "open",
    baseRefName: "main",
    headRefName: "feat/workspace-search",
    isMerged: false,
    isDraft: false,
    mergeable: "MERGEABLE",
    checks: [],
    checksStatus: "none",
    reviewDecision: null,
    repoOwner: "acme",
    repoName: "web",
    ...overrides,
  };
}

/**
 * Stands in for the forge, which the test daemon has no account on. The app hears about the given
 * pull request wherever the daemon would report one, until `show` replaces it.
 */
export async function servePullRequest(
  page: Page,
  initial: PullRequestFixture | null,
): Promise<{ show: (pullRequest: PullRequestFixture | null) => void }> {
  let current = initial;
  const describe = (cwd: string, requestId: string): PullRequestStatusPayload => ({
    cwd,
    status: current,
    githubFeaturesEnabled: true,
    authState: "authenticated",
    forge: "github",
    error: null,
    requestId,
  });

  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    const assemble = createWsFrameAssembler();
    const answer = (type: string, payload: object) =>
      browser.send(JSON.stringify({ type: "session", message: { type, payload } }));

    browser.onMessage((frame) => {
      const message = parseWsJsonFrame<SessionFrame>(frame)?.message;
      const { cwd = "", requestId = "" } = message ?? {};
      if (message?.type === "checkout_pr_status_request") {
        answer("checkout_pr_status_response", describe(cwd, requestId));
        return;
      }
      if (message?.type === "pull_request_timeline_request") {
        answer("pull_request_timeline_response", {
          cwd,
          prNumber: message.prNumber,
          items: [],
          requestId,
          authState: "authenticated",
        });
        return;
      }
      server.send(frame);
    });
    server.onMessage((frame) => {
      const assembled = assemble(frame);
      if (!assembled) {
        return;
      }
      const envelope = assembled.text ? parseWsJsonFrame<SessionFrame>(assembled.text) : null;
      const payload = envelope?.message?.payload;
      if (envelope?.message?.type === "checkout_status_update" && payload?.prStatus) {
        payload.prStatus = describe(payload.cwd ?? "", payload.prStatus.requestId);
        browser.send(JSON.stringify(envelope));
        return;
      }
      sendWsFrames(browser, assembled.frames);
    });
  });
  return {
    show: (pullRequest) => {
      current = pullRequest;
    },
  };
}
