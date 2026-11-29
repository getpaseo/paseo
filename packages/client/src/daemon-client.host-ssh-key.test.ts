import { describe, expect, test, vi } from "vitest";
import { DaemonClient, type DaemonTransport } from "./daemon-client.js";
import { createPaseoApi } from "./index.js";

/** A daemon that admits the client with `features` and records every request it receives. */
function createFakeTransport(features: Record<string, boolean>): {
  transport: DaemonTransport;
  sentTypes: () => string[];
} {
  const sent: { type: string; message?: { type?: string } }[] = [];
  const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void | Promise<void>>();
  const closeHandlers = new Set<(event?: unknown) => void>();

  const transport: DaemonTransport = {
    onOpen(handler) {
      queueMicrotask(() => handler());
      return () => undefined;
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    onError() {
      return () => undefined;
    },
    send(data) {
      if (typeof data !== "string") return;
      const parsed = JSON.parse(data) as { type: string; message?: { type?: string } };
      sent.push(parsed);
      if (parsed.type !== "hello") return;
      const serverInfo = JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: { status: "server_info", serverId: "srv_test", version: "0.18.2", features },
        },
      });
      queueMicrotask(() => {
        for (const handler of messageHandlers) void handler(serverInfo, false);
      });
    },
    close() {
      for (const handler of closeHandlers) handler({ code: 1000, reason: "closed" });
    },
  };
  const sentTypes = () => sent.map((entry) => entry.message?.type ?? entry.type);
  return { transport, sentTypes };
}

async function connectedClient(features: Record<string, boolean>) {
  const fake = createFakeTransport(features);
  const client = new DaemonClient({
    url: "ws://127.0.0.1:6767/ws",
    clientId: "test-client",
    transportFactory: () => fake.transport,
  });
  await client.connect();
  return { client, sentTypes: fake.sentTypes };
}

const WITH_KEY_FILE = "ssh://deploy@build-box?identityFile=%7E%2F.ssh%2Fpaseo";

describe("saving a host with an SSH key file", () => {
  test("asks for an update when the managing daemon predates key files", async () => {
    const { client, sentTypes } = await connectedClient({ connectedHosts: true });

    await expect(client.addHost({ connection: WITH_KEY_FILE })).rejects.toMatchObject({
      code: "unsupported_capability",
      message: "Update the managing daemon to use SSH key files",
    });
    await expect(client.updateHost("reg_1", { connection: WITH_KEY_FILE })).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    expect(sentTypes()).not.toContain("hosts.add.request");
    expect(sentTypes()).not.toContain("hosts.update.request");
    await client.close();
  });

  test("sends the request to a daemon that advertises key files, and others as before", async () => {
    const { client, sentTypes } = await connectedClient({
      connectedHosts: true,
      sshIdentityFile: true,
    });

    const withKey = client.addHost({ connection: WITH_KEY_FILE });
    await vi.waitFor(() => expect(sentTypes()).toContain("hosts.add.request"));
    await client.close();
    await withKey.catch(() => undefined);

    const older = await connectedClient({ connectedHosts: true });
    const withoutKey = older.client.addHost({ connection: "ssh://deploy@build-box" });
    await vi.waitFor(() => expect(older.sentTypes()).toContain("hosts.add.request"));
    await older.client.close();
    await withoutKey.catch(() => undefined);
  });

  test("tells SDK users whether the daemon takes key files, before they save anything", async () => {
    const current = await connectedClient({ connectedHosts: true, sshIdentityFile: true });
    const older = await connectedClient({ connectedHosts: true });

    expect(createPaseoApi(current.client).hosts.supportsSshIdentityFile()).toBe(true);
    expect(createPaseoApi(older.client).hosts.supportsSshIdentityFile()).toBe(false);
    expect(current.sentTypes()).not.toContain("hosts.add.request");
    await current.client.close();
    await older.client.close();
  });
});
