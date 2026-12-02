export async function withDeliveryLock<T>(
  item: { serverId: string; agentId: string },
  operation: () => Promise<T>,
): Promise<T> {
  const name = JSON.stringify(["paseo-outbox", item.serverId, item.agentId]);
  if (typeof navigator !== "undefined" && navigator.locks)
    return navigator.locks.request(name, operation);
  return operation();
}
