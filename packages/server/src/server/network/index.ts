import { request as httpRequest, type Agent, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Socket, BlockList, isIP, isIPv6 } from "node:net";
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

/** @package */
export function tunnelProxy(host: string, address: string, port: number): URL | undefined {
  // Tunnel opens carry no URL scheme. Limit HTTPS proxying to its standard port.
  if (port !== 443 || !environment.httpsProxy || address.includes("%")) return undefined;
  const ipv6 = isIPv6(address);
  if (directAddresses.check(address, ipv6 ? "ipv6" : "ipv4")) return undefined;
  if (bypassProxy(host, port)) return undefined;

  return new URL(environment.httpsProxy);
}

function createTunnelProxyRequest(
  proxy: URL,
  address: string,
  port: number,
  signal: AbortSignal,
): ClientRequest {
  const ipv6 = isIPv6(address);
  // Match NO_PROXY on the requested host, but never let a proxy re-resolve it.
  const target = `${ipv6 ? `[${address}]` : address}:${port}`;

  const authorization = proxyAuthorization(proxy);
  const request = proxy.protocol === "https:" ? httpsRequest : httpRequest;
  return request(proxy.origin, {
    signal,
    agent: false,
    method: "CONNECT",
    path: target,
    // Host describes the tunnel destination. The outer TLS handshake is with the proxy.
    servername: isIP(proxy.hostname) || proxy.hostname.startsWith("[") ? "" : proxy.hostname,
    headers: {
      host: target,
      ...(authorization && { "proxy-authorization": authorization }),
    },
  });
}

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export async function dialTunnel(
  { host, addresses, port }: { host: string; addresses: ResolvedAddress[]; port: number },
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket> {
  let lastError: unknown = new Error("No addresses to dial");
  const deadlineMs = Date.now() + timeoutMs;
  let attemptedProxy = false;

  for (const entry of addresses) {
    signal.throwIfAborted();
    const remainingMs = deadlineMs - Date.now();
    if (attemptedProxy && remainingMs <= 0) break;
    try {
      const proxy = tunnelProxy(host, entry.address, port);
      if (proxy) {
        attemptedProxy = true;
        return await dialProxy(
          createTunnelProxyRequest(proxy, entry.address, port, signal),
          remainingMs,
        );
      }
      // A mixed DNS answer must not turn proxy failure into a direct retry.
      if (attemptedProxy) continue;
      return await dialSingleAddress(signal, entry, port, Math.max(100, remainingMs));
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError;
}

async function dialProxy(request: ClientRequest, timeoutMs: number): Promise<Socket> {
  const timer = setTimeout(() => {
    request.destroy(Object.assign(new Error("Proxy CONNECT timed out"), { code: "ETIMEDOUT" }));
  }, timeoutMs);
  try {
    return await new Promise<Socket>((resolve, reject) => {
      request.once("error", (error: NodeJS.ErrnoException) => {
        // The close frame goes to the client. Keep proxy details on the daemon.
        reject(Object.assign(new Error("Proxy CONNECT failed"), { code: error.code }));
      });
      request.once("connect", (response, socket, head) => {
        if (response.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`Proxy CONNECT returned HTTP ${response.statusCode}`));
          return;
        }
        // The browser owns TLS. Preserve any bytes read alongside the CONNECT response.
        socket.allowHalfOpen = true;
        if (head.length) socket.unshift(head);
        resolve(socket);
      });
      request.end();
    });
  } finally {
    clearTimeout(timer);
  }
}

function dialSingleAddress(
  signal: AbortSignal,
  address: ResolvedAddress,
  port: number,
  timeoutMs: number,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = new Socket({ allowHalfOpen: true });
    const cancel = () => {
      socket.destroy();
    };
    signal.addEventListener("abort", cancel, { once: true });
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      signal.removeEventListener("abort", cancel);
      settled = true;
      socket.destroy();
      const err = new Error(`TCP connect timed out after ${timeoutMs}ms`) as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      reject(err);
    }, timeoutMs);

    const finish = (cb: () => void) => {
      if (settled) return;
      signal.removeEventListener("abort", cancel);
      settled = true;
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      cb();
    };

    const onConnect = () => finish(() => resolve(socket));
    const onError = (err: Error) =>
      finish(() => {
        socket.destroy();
        reject(err);
      });
    const onClose = () =>
      finish(() => {
        reject(new Error("TCP socket closed before connect completed"));
      });

    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);

    // Pass the already-validated IP directly with a pinned lookup callback so Node never re-resolves DNS.
    socket.connect({
      host: address.address,
      port,
      family: address.family,
      lookup: (_hostname, _options, callback) => {
        callback(null, address.address, address.family);
      },
    });
  });
}
