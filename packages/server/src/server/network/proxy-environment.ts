import type { Agent } from "node:http";
import { isLoopbackHostname, normalizeHostname } from "@getpaseo/protocol/daemon-endpoints";
import { HttpsProxyAgent } from "https-proxy-agent";

export interface ProxyEnvironment {
  httpProxy: string;
  httpsProxy: string;
  noProxy: string;
}

export function readProxyEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): {
  environment: ProxyEnvironment;
  ignored: string[];
} {
  // process.env lookups are case-insensitive on Windows. Read each actual entry once.
  const values = new Map(
    Object.entries(env).map(([name, value]) => [
      platform === "win32" ? name.toLowerCase() : name,
      value,
    ]),
  );
  const ignored: string[] = [];
  function proxy(variable: string): string | undefined {
    const value = values.get(variable);
    if (value === undefined) return undefined;
    if (!value.trim()) return undefined;
    try {
      const url = new URL(value.includes("://") ? value : `http://${value}`);
      if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new Error("Unsupported proxy protocol");
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
      return url.href;
    } catch {
      ignored.push(variable);
      return undefined;
    }
  }
  const httpProxy = proxy("http_proxy") ?? proxy("HTTP_PROXY") ?? "";
  return {
    environment: {
      httpProxy,
      httpsProxy: proxy("https_proxy") ?? proxy("HTTPS_PROXY") ?? httpProxy,
      noProxy: values.get("no_proxy") ?? values.get("NO_PROXY") ?? "",
    },
    ignored,
  };
}

export function webSocketProxyAgentForEnvironment(
  address: string,
  proxyEnvironment: ProxyEnvironment,
): Agent | undefined {
  const url = new URL(address);
  const hostname = normalizeHostname(url);
  if (isLoopbackHostname(hostname)) return undefined;
  const port = url.port || (url.protocol === "wss:" ? "443" : "80");
  const entries = proxyEnvironment.noProxy.toLowerCase().split(/[,\s]+/);
  if (
    entries.some((entry) => {
      if (entry === "*") return true;
      const match = entry.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
      if (match && Number(match[2]) !== Number(port)) return false;
      const host = (match ? match[1]! : entry).replace(/^\[|\]$/g, "").replace(/^\*?\./, "");
      return host !== "" && (hostname === host || hostname.endsWith(`.${host}`));
    })
  )
    return undefined;
  const proxy = url.protocol === "wss:" ? proxyEnvironment.httpsProxy : proxyEnvironment.httpProxy;
  return proxy ? new HttpsProxyAgent(proxy) : undefined;
}

/** Read proxy settings for WebSockets from an explicit environment without mutating global fetch. */
export function createWebSocketProxyAgent(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): (address: string) => Agent | undefined {
  const { environment: proxyEnvironment } = readProxyEnvironment(env, platform);
  return (address) => webSocketProxyAgentForEnvironment(address, proxyEnvironment);
}
