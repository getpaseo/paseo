/**
 * Normalizes an HTTP(S) proxy URL. A value without a scheme is read as HTTP.
 * Returns undefined for empty, malformed, or non-HTTP(S) values such as socks5://.
 */
export function parseProxyUrl(value: string): string | undefined {
  if (!value.trim()) return undefined;
  try {
    const url = new URL(value.includes("://") ? value : `http://${value}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url.href;
  } catch {
    return undefined;
  }
}

/** The proxy's scheme and host, safe to log because it omits credentials. */
export function describeProxyUrl(proxyUrl: string): string {
  const url = new URL(proxyUrl);
  return `${url.protocol}//${url.host}`;
}
