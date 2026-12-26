export function parseSafeInteger(value: string, options?: { signed: boolean }): number | undefined {
  const pattern = options?.signed ? /^-?\d+$/ : /^\d+$/;
  if (!pattern.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
