import type { Agent } from "node:http";
import { EnvHttpProxyAgent, Pool, setGlobalDispatcher } from "undici";
import { HttpsProxyAgent } from "https-proxy-agent";
import { parseProxyUrl } from "./proxy-url.js";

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
    const parsed = parseProxyUrl(value);
    if (parsed === undefined) ignored.push(variable);
    return parsed;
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

function proxyClient(origin: URL, options: object) {
  const pool = new Pool(origin, options);
  if (!origin.username && !origin.password) return pool;
  const credentials = `${decodeURIComponent(origin.username)}:${decodeURIComponent(origin.password)}`;
  const authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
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

function bypassesProxy(url: URL, noProxy: string): boolean {
  const hostname = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "wss:" ? "443" : "80");
  return bypassList(noProxy)
    .toLowerCase()
    .split(/[,\s]+/)
    .some((entry) => {
      if (entry === "*") return true;
      const match = entry.match(/^(.+):(\d+)$/);
      if (match && Number(match[2]) !== Number(port)) return false;
      const host = (match ? match[1]! : entry).replace(/^\*?\./, "");
      return host !== "" && (hostname === host || hostname.endsWith(`.${host}`));
    });
}

/** ws uses Node HTTP agents rather than the fetch dispatcher. */
export function webSocketProxyAgent(address: string): Agent | undefined {
  const url = new URL(address);
  if (bypassesProxy(url, environment.noProxy)) return undefined;
  const proxy = url.protocol === "wss:" ? environment.httpsProxy : environment.httpProxy;
  return proxy ? new HttpsProxyAgent(proxy) : undefined;
}

/**
 * The relay's configured proxy replaces the environment proxy and its NO_PROXY list for relay
 * sockets only. Loopback relays stay direct. Without a configured proxy the environment applies.
 */
export function relayWebSocketProxyAgent(
  address: string,
  proxyUrl: string | undefined,
): Agent | undefined {
  if (proxyUrl === undefined) return webSocketProxyAgent(address);
  if (bypassesProxy(new URL(address), "")) return undefined;
  return new HttpsProxyAgent(proxyUrl);
}
