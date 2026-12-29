import { request as httpRequest, type Agent, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, isIPv6 } from "node:net";
import { EnvHttpProxyAgent, Pool, setGlobalDispatcher } from "undici";
import { HttpsProxyAgent } from "https-proxy-agent";

interface ProxyEnvironment {
  httpProxy: string;
  httpsProxy: string;
  noProxy: string;
}

let environment = readEnvironment(process.env, process.platform).environment;

function readEnvironment(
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

function bypassList(noProxy: string): string {
  return noProxy.split(/[,\s]+/).includes("*") ? "*" : `${noProxy},localhost,127.0.0.1,[::1],::1`;
}

function proxyAuthorization(origin: URL): string | undefined {
  if (!origin.username && !origin.password) return undefined;
  const credentials = `${decodeURIComponent(origin.username)}:${decodeURIComponent(origin.password)}`;
  return `Basic ${Buffer.from(credentials).toString("base64")}`;
}

function proxyClient(origin: URL, options: object) {
  const pool = new Pool(origin, options);
  const authorization = proxyAuthorization(origin);
  if (!authorization) return pool;
  // This pool only sends CONNECT requests to this proxy, never requests to the origin.
  // undici's URL auth requires both fields; HTTP Basic also permits either field to be empty.
  return pool.compose(
    (dispatch) => (request, handler) =>
      dispatch(
        {
          ...request,
          headers: { ...request.headers, "proxy-authorization": authorization },
        },
        handler,
      ),
  );
}

/** Install once at startup; return ignored variable names for logging without exposing credentials. */
export function initializeEnvironmentProxy(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const resolved = readEnvironment(env, platform);
  environment = resolved.environment;
  setGlobalDispatcher(
    new EnvHttpProxyAgent({
      httpProxy: environment.httpProxy,
      httpsProxy: environment.httpsProxy,
      noProxy: bypassList(environment.noProxy),
      clientFactory: proxyClient,
    }),
  );
  return resolved.ignored;
}

function bypassProxy(destination: string, port: number): boolean {
  const hostname = isIPv6(destination) ? `[${destination}]` : destination;
  const entries = bypassList(environment.noProxy)
    .toLowerCase()
    .split(/[,\s]+/);
  return entries.some((entry) => {
    if (entry === "*") return true;
    // A bare IPv6 literal has no port suffix, even when the last group is decimal.
    if (isIPv6(entry)) return hostname === `[${entry}]`;
    const match = entry.match(/^(.+):(\d+)$/);
    if (match && Number(match[2]) !== port) return false;
    const host = (match ? match[1]! : entry).replace(/^\*?\./, "");
    return host !== "" && (hostname === host || hostname.endsWith(`.${host}`));
  });
}

/** ws uses Node HTTP agents rather than the fetch dispatcher. */
export function webSocketProxyAgent(address: string): Agent | undefined {
  const url = new URL(address);
  const port = Number(url.port || (url.protocol === "wss:" ? 443 : 80));
  if (bypassProxy(url.hostname.toLowerCase(), port)) return undefined;
  const proxy = url.protocol === "wss:" ? environment.httpsProxy : environment.httpProxy;
  return proxy ? new HttpsProxyAgent(proxy) : undefined;
}

// Keep host-local routes (including IPv4-mapped IPv6) on the daemon's network.
const directAddresses = new BlockList();
directAddresses.addSubnet("0.0.0.0", 8);
directAddresses.addSubnet("10.0.0.0", 8);
directAddresses.addSubnet("100.64.0.0", 10);
directAddresses.addSubnet("127.0.0.0", 8);
directAddresses.addSubnet("172.16.0.0", 12);
directAddresses.addSubnet("192.168.0.0", 16);
directAddresses.addSubnet("224.0.0.0", 3);
directAddresses.addAddress("::", "ipv6");
directAddresses.addAddress("::1", "ipv6");
directAddresses.addSubnet("fc00::", 7, "ipv6");
directAddresses.addSubnet("ff00::", 8, "ipv6");

export function createTunnelProxyRequest(
  host: string,
  address: string,
  port: number,
): ClientRequest | undefined {
  // Tunnel opens carry no URL scheme. Limit HTTPS proxying to its standard port.
  if (port !== 443 || !environment.httpsProxy || address.includes("%")) return undefined;
  const ipv6 = isIPv6(address);
  if (directAddresses.check(address, ipv6 ? "ipv6" : "ipv4")) return undefined;
  if (bypassProxy(host.trim().toLowerCase().replace(/\.+$/, ""), port)) return undefined;

  // Match NO_PROXY on the requested host, but never let a proxy re-resolve it.
  const target = `${ipv6 ? `[${address}]` : address}:${port}`;
  const proxy = new URL(environment.httpsProxy);
  const authorization = proxyAuthorization(proxy);
  const request = proxy.protocol === "https:" ? httpsRequest : httpRequest;
  return request(proxy.origin, {
    agent: false,
    method: "CONNECT",
    path: target,
    // Host describes the tunnel destination. The outer TLS handshake is with the proxy.
    servername: isIP(proxy.hostname) || proxy.hostname.startsWith("[") ? "" : proxy.hostname,
    headers: { host: target, ...(authorization && { "proxy-authorization": authorization }) },
  });
}
