// The error `fs.access` rejects with, for probes that stand in for it.
export function recordAccessError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: access`), { code });
}
