export function formatSystemError(message: string): string | undefined {
  const normalized = message.trim();
  return normalized ? `[System Error] ${normalized}` : undefined;
}
