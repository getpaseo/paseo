import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

const REVOKE_TIMEOUT_MS = 3000;

/** The credential `client`'s session can ask its host to revoke, or null when it cannot. */
export function revocableCredentialId(client: DaemonClient | null): string | null {
  if (!client?.isConnected) return null;
  return client.getLastServerInfoMessage()?.currentCredentialId ?? null;
}

/**
 * Asks the host to revoke the credential `client` was admitted with, then closes it. Best effort: a
 * host that cannot be reached keeps the credential until an owner removes the device.
 */
export async function revokeCredentialAndClose(
  client: DaemonClient,
  options?: { replacedBy: DaemonClient },
): Promise<void> {
  client.setReconnectEnabled(false);
  // Read now: the connection can have changed since the user was asked.
  const credentialId = revocableCredentialId(client);
  const replacementId = options?.replacedBy.getLastServerInfoMessage()?.currentCredentialId;
  // A replacement revokes only when the new session holds a different credential.
  const superseded = !options || (replacementId && replacementId !== credentialId);
  if (credentialId && superseded) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, REVOKE_TIMEOUT_MS);
    });
    await Promise.race([
      client.revokeAccessCredential(credentialId).catch(() => undefined),
      timeout,
    ]);
    clearTimeout(timer);
  }
  await client.close().catch(() => undefined);
}
