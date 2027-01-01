import { execFile } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { matchesGlob } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function readSettings(): Promise<string> {
  const { stdout } = await run("/usr/sbin/scutil", ["--proxy"], {
    encoding: "utf8",
    timeout: 1000,
    maxBuffer: 64 * 1024,
  });
  return stdout;
}

function proxyUrl(settings: Map<string, string>, protocol: "HTTP" | "HTTPS"): string {
  if (settings.get(`${protocol}Enable`) !== "1") return "";
  const host = settings.get(`${protocol}Proxy`) ?? "";
  const port = settings.get(`${protocol}Port`) ?? "";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return "";
  const name = host.replace(/^\[(.+)\]$/, "$1");
  const ipv6 = isIP(name) === 6;
  if (!ipv6 && !/^[\w.-]+$/.test(host)) return "";
  const address = ipv6 ? `[${name}]` : host;
  // The HTTPS setting names an HTTP CONNECT proxy for secure destinations.
  return new URL(`http://${address}:${port}`).href;
}

function systemBypass(exceptions: string[], excludeSimple: boolean) {
  const networks = new BlockList();
  networks.addSubnet("127.0.0.0", 8);
  networks.addAddress("::1", "ipv6");
  const hosts: string[] = [];
  for (const entry of exceptions) {
    const subnet = entry.match(/^([\da-f.:]+)\/(\d+)$/i);
    if (!subnet) {
      hosts.push(entry.toLowerCase().replace(/^\[(.+)\]$/, "$1"));
      continue;
    }
    // System Settings also prints abbreviated IPv4 networks, e.g. 169.254/16.
    let address = subnet[1];
    if (/^\d+(?:\.\d+){0,2}$/.test(address)) {
      address += ".0".repeat(4 - address.split(".").length);
    }
    networks.addSubnet(address, Number(subnet[2]), isIP(address) === 6 ? "ipv6" : "ipv4");
  }
  return (hostname: string) => {
    const host = hostname.replace(/^\[|\]$|\.$/g, "");
    if (host === "localhost" || host.endsWith(".localhost")) return true;
    const ip = isIP(host);
    if (ip && networks.check(host, ip === 6 ? "ipv6" : "ipv4")) return true;
    if (excludeSimple && !ip && !host.includes(".")) return true;
    return hosts.some((pattern) =>
      pattern.includes("*") ? matchesGlob(host, pattern) : host === pattern,
    );
  };
}

export async function macOSSystemProxy(read: () => string | Promise<string> = readSettings) {
  try {
    const output = await read();
    // Only the top-level settings apply. Ignore nested per-interface dictionaries.
    const settings = new Map<string, string>();
    for (const match of output.matchAll(/^  (\w+) : (.+)$/gm)) settings.set(match[1], match[2]);
    if (
      settings.get("ProxyAutoConfigEnable") === "1" ||
      settings.get("ProxyAutoDiscoveryEnable") === "1"
    )
      return undefined;
    const httpProxy = proxyUrl(settings, "HTTP");
    const httpsProxy = proxyUrl(settings, "HTTPS");
    if (!httpProxy && !httpsProxy) return undefined;
    const list = output.match(/^  ExceptionsList : <array> \{\n([\s\S]*?)^  \}/m)?.[1] ?? "";
    const exceptions = Array.from(list.matchAll(/^    \d+ : (.+)$/gm), (match) => match[1]);
    const excluded = systemBypass(exceptions, settings.get("ExcludeSimpleHostnames") === "1");
    return {
      httpProxy,
      httpsProxy,
      bypass(url: URL) {
        const secure = url.protocol === "https:" || url.protocol === "wss:";
        return !(secure ? httpsProxy : httpProxy) || excluded(url.hostname);
      },
    };
  } catch {
    // Missing scutil, timeouts and malformed settings must not block daemon startup.
    return undefined;
  }
}
