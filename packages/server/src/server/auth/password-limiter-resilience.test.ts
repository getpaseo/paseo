import { compare } from "bcryptjs";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { hashDaemonPassword } from "../auth.js";
import { createDeviceKey } from "../test-utils/admission-client.js";
import { createAdmissionHosts, hashPassword, PASSWORD } from "../test-utils/admission-host.js";
import { gate } from "../test-utils/gate.js";
import { DaemonPasswordStore } from "./daemon-password-store.js";
import { PasswordAttemptLimiter } from "./password-attempt-limiter.js";

const hosts = createAdmissionHosts();

afterEach(async () => {
  await hosts.stopAll();
});

afterAll(async () => {
  await hosts.dispose();
});

async function postAgentMcp(port: number, bearer: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/_internal/mcp/agents`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      Authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "password-limiter-test", version: "1.0.0" },
      },
    }),
  });
  await response.text();
  return response.status;
}

const currentApp = (password = PASSWORD) => ({
  password,
  key: createDeviceKey(),
  keepsHostPassword: true,
});

describe("host password limiter resilience", () => {
  test("bypasses saturated bcrypt slots across direct WS, relay WS, HTTP, MCP, and setPassword once warm", async () => {
    const slot1 = gate();
    const slot2 = gate();
    const hash = hashPassword(PASSWORD);
    const passwordStore = new DaemonPasswordStore({
      initialHash: hash,
      limiter: new PasswordAttemptLimiter({ maxConcurrent: 2, maxQueued: 0 }),
      comparePassword: async (candidate, storedHash) => {
        if (candidate === "hold-slot-1") {
          await slot1.pass();
          return false;
        }
        if (candidate === "hold-slot-2") {
          await slot2.pass();
          return false;
        }
        return compare(candidate, storedHash);
      },
    });
    const host = await hosts.startEmpty({
      auth: {
        password: hash,
        passwordStore,
        getPasswordHash: () => passwordStore.getPasswordHash(),
        verifyPassword: (candidate, options) => passwordStore.verify(candidate, options),
      },
    });

    const ownerSession = await host.connect("direct", currentApp());
    expect(ownerSession.outcome).toBe("owner");

    const holder1 = host.admissionOutcome("direct", { password: "hold-slot-1" });
    const holder2 = host.admissionOutcome("relay", { password: "hold-slot-2" });
    try {
      await Promise.all([slot1.entered, slot2.entered]);

      expect(await host.admissionOutcome("direct", { password: "wrong-third" })).toBe(
        "closed 1013 Too many password attempts",
      );
      expect(await host.httpStatus("direct", "wrong-third")).toBe(429);
      expect(await postAgentMcp(host.port, "wrong-third")).toBe(429);

      expect(await host.admissionOutcome("direct", currentApp())).toBe("owner");
      expect(await host.admissionOutcome("direct", { password: PASSWORD })).toBe("owner");
      expect(await host.admissionOutcome("relay", currentApp())).toBe("owner");
      expect(await host.admissionOutcome("relay", { password: PASSWORD })).toBe("owner");
      expect(await host.httpStatus("direct", PASSWORD)).toBe(200);
      expect(await postAgentMcp(host.port, PASSWORD)).toBe(200);

      const setResponse = await ownerSession.request({
        type: "daemon.auth.password.set.request",
        password: "rotated-password",
        currentPassword: PASSWORD,
      });
      expect(setResponse).toMatchObject({
        type: "daemon.auth.password.set.response",
        payload: { passwordConfigured: true },
      });
      expect(await host.admissionOutcome("direct", currentApp("rotated-password"))).toBe("owner");
    } finally {
      slot1.release();
      slot2.release();
      await Promise.allSettled([holder1, holder2]);
    }
  }, 30_000);

  test("keeps legitimate direct WS, relay WS, and HTTP logins fast under a live cost-12 bcrypt wrong-password flood", async () => {
    const host = await hosts.startEmpty({
      auth: { password: hashDaemonPassword(PASSWORD), managedByEnv: false },
    });
    expect(await host.admissionOutcome("direct", currentApp())).toBe("owner");

    const flood = { stopped: false, attempts: 0, admitted: 0 };
    const floodWorker = async (kind: "direct" | "relay" | "http", id: number): Promise<void> => {
      for (let i = 1; !flood.stopped; i += 1) {
        flood.attempts += 1;
        const wrong = `wrong-${kind}-${id}-${i}`;
        if (kind === "http") {
          if ((await host.httpStatus("direct", wrong).catch(() => 0)) === 200) flood.admitted += 1;
        } else {
          const outcome = await host
            .admissionOutcome(kind, { password: wrong })
            .catch(() => "closed");
          if (outcome.startsWith("owner")) flood.admitted += 1;
        }
      }
    };

    const flooders = (["direct", "relay", "http"] as const).flatMap((kind) => [
      floodWorker(kind, 1),
      floodWorker(kind, 2),
    ]);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const startedAt = Date.now();
      const results = await Promise.all([
        host.admissionOutcome("direct", currentApp()),
        host.admissionOutcome("direct", { password: PASSWORD }),
        host.admissionOutcome("relay", currentApp()),
        host.admissionOutcome("relay", { password: PASSWORD }),
        host.httpStatus("direct", PASSWORD),
      ]);
      expect(results).toEqual(["owner", "owner", "owner", "owner", 200]);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    } finally {
      flood.stopped = true;
      await Promise.allSettled(flooders);
    }

    expect(flood.attempts).toBeGreaterThan(0);
    expect(flood.admitted).toBe(0);
  }, 30_000);
});
