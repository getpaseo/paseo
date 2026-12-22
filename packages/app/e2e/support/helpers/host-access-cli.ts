import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  encodeConnectionOffer,
  parseConnectionOfferFromUrl,
  type ConnectionOffer,
} from "@getpaseo/protocol/connection-offer";
import { serializeConnectionUriForStorage } from "@getpaseo/protocol/daemon-endpoints";
import type { LinkedHost } from "./host-confirmation";
import type { IsolatedHostDaemon } from "./isolated-host-daemon";

const execFileAsync = promisify(execFile);

type Daemon = Pick<IsolatedHostDaemon, "paseoHome">;

/** What the owner does at the machine that runs `daemon`, through `paseo access`. */
async function paseoAccess<T>(daemon: Daemon, args: string[]): Promise<T> {
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.resolve(__dirname, "../../../../cli/dist/index.js"), "access", ...args, "--json"],
    {
      env: { ...process.env, PASEO_HOME: daemon.paseoHome, PASEO_PASSWORD: undefined },
      timeout: 30_000,
    },
  );
  return JSON.parse(stdout) as T;
}

export interface HostInvite {
  invitationId: string;
  /** The `#offer=` fragment of the app link, which this test's app can open or paste. */
  offerFragment: string;
  link: string;
}

async function createInvite(daemon: Daemon, args: string[]): Promise<HostInvite> {
  const invite = await paseoAccess<{ invitationId: string; links: { app?: string } }>(daemon, [
    "invite",
    ...args,
  ]);
  const link = invite.links.app;
  if (!link) throw new Error("The daemon offered no relay app link for the invitation");
  const offerStart = link.indexOf("#offer=");
  if (offerStart < 0) throw new Error("The invitation link carries no offer");
  return {
    invitationId: invite.invitationId,
    offerFragment: link.slice(offerStart),
    link,
  };
}

function readOffer(invite: HostInvite): ConnectionOffer {
  const offer = parseConnectionOfferFromUrl(invite.link);
  if (!offer) throw new Error("The invitation link carries no offer");
  return offer;
}

/** A pairing link for `daemon` that carries no invitation, as hosts shared before accounts did. */
export async function pairingLinkWithoutInvite(daemon: Daemon): Promise<{
  /** Opens the link from the settings page, so only the link can move the app elsewhere. */
  path: string;
  host: LinkedHost;
}> {
  const invite = await inviteNewAccount(daemon, "unused");
  const offer = readOffer(invite);
  delete offer.invite;
  await revokeInvitation(daemon, invite);
  return {
    path: `/settings/general#offer=${encodeConnectionOffer(offer)}`,
    host: {
      serverId: offer.serverId,
      relayEndpoint: offer.relay.endpoint,
      daemonPublicKeyB64: offer.daemonPublicKeyB64,
    },
  };
}

/** The same invitation as a link that dials `daemon` on this machine, without the relay. */
export function directInviteLink(daemon: { port: number }, invite: HostInvite): string {
  return serializeConnectionUriForStorage({
    host: "127.0.0.1",
    port: daemon.port,
    isIpv6: false,
    useTls: false,
    invite: readOffer(invite).invite,
  });
}

export function inviteNewAccount(daemon: Daemon, name: string): Promise<HostInvite> {
  return createInvite(daemon, ["--account", name]);
}

export async function inviteAnotherDevice(daemon: Daemon, name: string): Promise<HostInvite> {
  const account = await findAccount(daemon, name);
  return createInvite(daemon, ["--add-device", account.id]);
}

interface AccessList {
  accounts: { id: string; label: string; devices: { id: string }[] }[];
  invitations: { id: string }[];
}

async function findAccount(daemon: Daemon, name: string): Promise<AccessList["accounts"][number]> {
  const list = await paseoAccess<AccessList>(daemon, ["ls"]);
  const account = list.accounts.find((candidate) => candidate.label === name);
  if (!account) throw new Error(`No account named ${name}`);
  return account;
}

/** Devices that can still sign in as the account. */
export async function activeDeviceCount(daemon: Daemon, name: string): Promise<number> {
  return (await findAccount(daemon, name)).devices.length;
}

export async function pendingInvitationIds(daemon: Daemon): Promise<string[]> {
  const list = await paseoAccess<AccessList>(daemon, ["ls"]);
  return list.invitations.map((invitation) => invitation.id);
}

export async function revokeInvitation(daemon: Daemon, invite: HostInvite): Promise<void> {
  await paseoAccess(daemon, ["revoke", invite.invitationId]);
}

export async function revokeAccount(daemon: Daemon, name: string): Promise<void> {
  await paseoAccess(daemon, ["revoke", (await findAccount(daemon, name)).id]);
}

export async function revokeEveryDevice(daemon: Daemon, name: string): Promise<void> {
  for (const device of (await findAccount(daemon, name)).devices) {
    await paseoAccess(daemon, ["revoke", device.id]);
  }
}
