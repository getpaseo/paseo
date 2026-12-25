import { createHostClient } from "@getpaseo/client/node";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/access";
import { readOwnerEndpointFromHome } from "../../../../server/src/server/test-utils/owner-request";
import type { IsolatedHostDaemon } from "./isolated-host-daemon";

/** The person running a host, acting on it from that machine while the browser is someone else. */
export interface HostOwner {
  /** Renames the owner's own account. */
  setOwnName(name: string): Promise<void>;
  /** Sends a prompt as the owner and waits for the agent to finish its turn. */
  prompt(agentId: string, text: string): Promise<void>;
  /** A direct link that adds a device to a new account with this name. */
  inviteMember(name: string): Promise<string>;
  revokeMember(name: string): Promise<void>;
  /** Removes the one device on this account and leaves the account itself. */
  revokeMemberDevice(name: string): Promise<void>;
  close(): Promise<void>;
}

/** A connection the host lets in as its owner, changing nothing on it. The caller closes it. */
export async function connectAsOwner(daemon: IsolatedHostDaemon, clientId: string) {
  const endpoint = readOwnerEndpointFromHome(daemon.paseoHome);
  if (!endpoint) throw new Error(`Daemon in ${daemon.paseoHome} published no owner endpoint`);
  const client = createHostClient(endpoint, {
    clientId,
    clientType: "cli",
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
  } catch (error) {
    await client.close();
    throw error;
  }
  return client;
}

export async function connectHostOwner(daemon: IsolatedHostDaemon): Promise<HostOwner> {
  const client = await connectAsOwner(daemon, "cid_e2e_host_owner");
  try {
    await client.setAccessPolicy({ mode: "protected" });
  } catch (error) {
    await client.close();
    throw error;
  }

  async function findMember(name: string) {
    const { accounts } = await client.listAccessAccounts();
    const account = accounts.find((entry) => entry.label === name);
    if (!account) throw new Error(`Host has no account named ${name}`);
    return account;
  }

  return {
    async setOwnName(name) {
      await client.updateAccessAccount({ accountId: "owner", label: name });
    },
    async prompt(agentId, text) {
      await client.sendAgentMessage(agentId, text);
      await client.waitForFinish(agentId, 30_000);
    },
    async inviteMember(name) {
      const { token } = await client.createAccessInvitation({
        targetKind: "new_account",
        targetLabel: name,
        targetPermissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
      });
      return `tcp://127.0.0.1:${daemon.port}?invite=${encodeURIComponent(token)}`;
    },
    async revokeMember(name) {
      const account = await findMember(name);
      await client.revokeAccessAccount(account.id);
    },
    async revokeMemberDevice(name) {
      const account = await findMember(name);
      const device = account.credentials?.find((credential) => !credential.revokedAt);
      if (!device) throw new Error(`Account ${name} has no device to revoke`);
      await client.revokeAccessCredential(device.id);
    },
    close: () => client.close(),
  };
}
