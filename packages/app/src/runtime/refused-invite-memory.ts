import { canRecoverWithPassword } from "@/hosts/host-refusal";
import { getConnectionHelloRejection } from "@/utils/test-daemon-connection";

/**
 * One pairing flow's memory of the invite its host refused. The host redeems an invite before it
 * checks a password, so an invite it refused would fail every retry that still carries it. A password
 * typed after that refusal retries without the invite.
 *
 * Only a refusal that accepts a password marks an invite as refused. A network error says nothing
 * about the invite, and a different invite is a new link that is redeemed.
 */
export class RefusedInviteMemory {
  private refused: string | undefined;

  /** Runs `connect` with the invite this attempt should send, and remembers a refusal of it. */
  async attempt<T>(
    invite: string | undefined,
    password: string | undefined,
    connect: (invite: string | undefined) => Promise<T>,
  ): Promise<T> {
    const retriesRefusedInvite =
      invite !== undefined && invite === this.refused && password !== undefined;
    try {
      return await connect(retriesRefusedInvite ? undefined : invite);
    } catch (error) {
      const rejection = getConnectionHelloRejection(error);
      if (invite !== undefined && rejection && canRecoverWithPassword(rejection)) {
        this.refused = invite;
      }
      throw error;
    }
  }
}
