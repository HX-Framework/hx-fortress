// The proxy that the connection to the control plane goes through.
//
// A host whose network lets traffic out only through a proxy names it in its
// environment, where every program on that host reads it: HTTPS_PROXY for an
// https or wss address, HTTP_PROXY for an http or ws one, and NO_PROXY for the
// hosts that are reached directly. Each may also be written in lower case.
// Bun's fetch reads them by itself. Its WebSocket does not, so the connection
// reads them here and hands the proxy to the socket it opens.

export type ProxyEnv = Readonly<Record<string, string | undefined>>;

/** The first of the values that is set to more than spaces, trimmed. */
function firstSet(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/** `host` and `port` of a NO_PROXY entry: `name`, `name:port`, `[v6]` or
 *  `[v6]:port`. A bare IPv6 address has no port. */
function splitEntry(entry: string): { host: string; port: string | null } {
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    if (end > 0) {
      const rest = entry.slice(end + 1);
      return { host: entry.slice(1, end), port: rest.startsWith(":") ? rest.slice(1) : null };
    }
  }
  const colons = entry.split(":").length - 1;
  if (colons === 1) {
    const [host, port] = entry.split(":");
    return { host: host ?? "", port: port || null };
  }
  return { host: entry, port: null };
}

/**
 * Whether NO_PROXY names this host, so it is reached directly.
 *
 * An entry is `*` (every host), a host name, a domain that covers its
 * subdomains (`example.com` and `.example.com` both cover `a.example.com`),
 * or an address. An entry with a port covers that port only.
 */
export function bypassesProxy(url: URL, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const secure = url.protocol === "wss:" || url.protocol === "https:";
  const port = url.port || (secure ? "443" : "80");
  for (const raw of noProxy.split(/[\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const named = splitEntry(entry);
    if (named.port && named.port !== port) continue;
    const name = named.host.replace(/^\*?\./, "");
    if (!name) continue;
    if (host === name || host.endsWith(`.${name}`)) return true;
  }
  return false;
}

/**
 * The proxy to reach `address` through, or undefined to connect directly: no
 * proxy is set for its scheme, or NO_PROXY names its host.
 */
export function proxyFor(address: string, env: ProxyEnv = process.env): string | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  const secure = url.protocol === "wss:" || url.protocol === "https:";
  const proxy = secure ? firstSet(env.HTTPS_PROXY, env.https_proxy) : firstSet(env.HTTP_PROXY, env.http_proxy);
  if (!proxy) return undefined;
  if (bypassesProxy(url, firstSet(env.NO_PROXY, env.no_proxy))) return undefined;
  return proxy;
}
