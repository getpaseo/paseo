import { randomUUID } from "node:crypto";
import {
  MockLoadTestAgentClient,
  MockLoadTestAgentSession,
} from "../agent/providers/mock-load-test-agent.js";
import { createTestPaseoDaemon } from "./paseo-daemon.js";

const firstResponse = Promise.withResolvers<void>();
let shouldDropPendingOnNextFailure = false;

class RetryQuestionSession extends MockLoadTestAgentSession {
  private attempts = 0;
  private droppedRequestIds = new Set<string>();

  override getPendingPermissions() {
    return super
      .getPendingPermissions()
      .filter((request) => !this.droppedRequestIds.has(request.id));
  }

  override async respondToPermission(
    requestId: string,
    response: Parameters<MockLoadTestAgentSession["respondToPermission"]>[1],
  ) {
    this.attempts += 1;
    process.send?.({ type: "attempt", requestId, response, sessionId: this.id });
    if (shouldDropPendingOnNextFailure) {
      shouldDropPendingOnNextFailure = false;
      this.droppedRequestIds.add(requestId);
      throw new Error(`No pending permission request with id '${requestId}'`);
    }
    if (this.attempts === 1) {
      await firstResponse.promise;
      throw new Error("Synthetic question response failure");
    }
    return super.respondToPermission(requestId, response);
  }
}

class RetryQuestionClient extends MockLoadTestAgentClient {
  override async createSession(config: Parameters<MockLoadTestAgentClient["createSession"]>[0]) {
    const session = new RetryQuestionSession({ config, sessionId: randomUUID() });
    session.subscribe((event) => {
      if (event.type === "permission_resolved") {
        process.send?.({
          type: "resolved",
          requestId: event.requestId,
          response: event.resolution,
          sessionId: session.id,
          pendingRequestIds: session.getPendingPermissions().map((request) => request.id),
        });
      }
    });
    return session;
  }
}

async function main(): Promise<void> {
  const daemon = await createTestPaseoDaemon({
    agentClients: { mock: new RetryQuestionClient() },
    isDev: true,
    mcpEnabled: false,
    corsAllowedOrigins: [`http://localhost:${process.env.E2E_METRO_PORT}`],
  });
  process.on("message", (message: unknown) => {
    if (message === "release") firstResponse.resolve();
    if (message === "drop-next") shouldDropPendingOnNextFailure = true;
  });
  const shutdown = async () => {
    firstResponse.resolve();
    await daemon.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  process.once("disconnect", () => void shutdown());
  process.send?.({ type: "ready", port: daemon.port, serverId: daemon.daemon.getServerId() });
}

void main().catch((error: unknown) => {
  process.send?.({ type: "error", error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
