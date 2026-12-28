/**
 * The pre-open send queue shared by both relay channels.
 *
 * Sends issued while the handshake is still in flight are held here and
 * flushed in order once the channel opens. Admission is count-only: the
 * pre-open wire size depends on the mode not yet negotiated, and the maximum
 * frame size belongs to the caller's transport (32 MiB relay vs larger direct
 * sockets), so a byte cap here would reject frames the transport can carry.
 *
 * A send beyond the cap rejects instead of evicting an accepted frame: the
 * evicted frame's sender has already been told "sent", so dropping it would
 * silently lose a session/RPC frame and leave the caller waiting for a reply
 * that never comes. The caller can retry once the channel opens.
 */
export const MAX_PENDING_SENDS = 200;

export function enqueuePendingSend(
  queue: Array<string | ArrayBuffer>,
  data: string | ArrayBuffer,
): void {
  if (queue.length >= MAX_PENDING_SENDS) {
    throw new Error(
      `Pre-open send queue full (${MAX_PENDING_SENDS} sends already queued); retry after the channel opens`,
    );
  }
  queue.push(data);
}
