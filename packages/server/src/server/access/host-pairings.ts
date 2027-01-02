import type { DeviceKeypair } from "@getpaseo/client/node";
import type { DaemonPermission } from "@getpaseo/protocol/messages";
import {
  enforcePermissionCeiling,
  requireIssuingAccount,
  requireManagePermission,
} from "./internal/authorize.js";
import { AccessError } from "./internal/errors.js";
import type {
  HostEnrollment,
  HostPairing,
  HostPairingStore,
  HostPairingToken,
  HostPeer,
  HostTokenRedemption,
} from "./internal/host-pairing-store.js";
import type { AccessCallerContext } from "./index.js";

export type { HostPairing, HostPairingToken, HostPeer, HostTokenRedemption };

export interface HostPairingsOptions {
  signingKey: DeviceKeypair;
  serverId: string;
  store: HostPairingStore;
  /** Runs once a pairing and its account are stored. */
  onPaired: (accountId: string) => void;
  /** Runs once a pairing and its account are gone. Resolves when the account is cleaned up. */
  onRemoved: (accountId: string) => Promise<void>;
}

/** The hosts this one is paired with. Each is an account here, signed in with the host's key. */
export class HostPairings {
  /** What this host proves itself to other hosts with. */
  readonly signingKey: DeviceKeypair;

  constructor(private readonly options: HostPairingsOptions) {
    this.signingKey = options.signingKey;
  }

  byServerId(serverId: string): HostPairing | null {
    return this.options.store.byServerId(serverId);
  }

  byAccount(accountId: string): HostPairing | null {
    return this.options.store.byAccount(accountId);
  }

  bySigningKey(signingKeyB64: string): HostPairing | null {
    return this.options.store.bySigningKey(signingKeyB64);
  }

  /** Pairs with a host whose key is known already. The same host and key again changes nothing. */
  enrollPeer(peer: HostPeer & { permissions: readonly DaemonPermission[] }): HostPairing {
    if (this.isSelf(peer)) {
      throw new AccessError("invalid_input", "A host cannot pair with itself");
    }
    return this.publish(this.options.store.enroll(peer));
  }

  /** Signs the host out for good. Resolves false when it was not paired. */
  async remove(serverId: string): Promise<boolean> {
    const accountId = this.options.store.remove(serverId);
    if (accountId === null) return false;
    await this.options.onRemoved(accountId);
    return true;
  }

  createToken(
    caller: AccessCallerContext,
    input: {
      name?: string;
      /** What the host may do here. `null` leaves it to be chosen, and `[]` grants nothing. */
      permissions: readonly DaemonPermission[] | null;
      /** `null` never expires. */
      expiresInMs: number | null;
      reusable?: boolean;
    },
  ): { pairingToken: HostPairingToken; token: string } {
    const createdByAccountId = requireIssuingAccount(caller);
    enforcePermissionCeiling(caller.permissions, input.permissions ?? []);
    return this.options.store.createToken({
      name: input.name?.trim() || null,
      permissions: input.permissions,
      reusable: input.reusable ?? false,
      expiresInMs: input.expiresInMs,
      createdByAccountId,
    });
  }

  /** The tokens a host can still pair with. */
  listTokens(caller: AccessCallerContext): HostPairingToken[] {
    requireManagePermission(caller);
    return this.options.store.listTokens();
  }

  /** Returns false when no usable token has this ID. Hosts it has paired stay paired. */
  revokeToken(caller: AccessCallerContext, tokenId: string): boolean {
    requireManagePermission(caller);
    return this.options.store.revokeToken(tokenId);
  }

  /** Pairs with a host that holds a token. The caller must have checked that it has the key. */
  redeemToken(input: HostPeer & { token: string }): HostTokenRedemption {
    if (this.isSelf(input)) {
      return {
        kind: "rejected",
        reason: "invalid_credential",
        message: "A host cannot pair with itself",
      };
    }
    const redemption = this.options.store.redeemToken(input);
    if (redemption.kind === "paired") this.publish(redemption);
    return redemption;
  }

  private isSelf(peer: HostPeer): boolean {
    return (
      peer.serverId === this.options.serverId || peer.signingKeyB64 === this.signingKey.publicKeyB64
    );
  }

  private publish({ pairing, created }: HostEnrollment): HostPairing {
    if (created) this.options.onPaired(pairing.accountId);
    return pairing;
  }
}
