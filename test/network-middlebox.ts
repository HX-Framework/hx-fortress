/**
 * The networks a customer's host can sit on, simulated for tests: a TCP proxy
 * between a client and a local server that misbehaves the way real networks
 * do, a proxy server of the kind a firewall makes a host go through, and a
 * server that takes a connection and never answers it.
 *
 * Each behaviour was measured on a real network:
 * - `idleCutMs`: a VPN closes a connection that carried nothing either way for
 *   60 s; bytes either way reset its clock.
 * - `blackholeAll()`: a NAT that forgets a connection stops passing it, in
 *   both directions, and closes nothing. Neither end hears a thing.
 * - `startForwardProxy()`: a proxy that a host must go through, which opens a
 *   connection for a `CONNECT` request and records where to.
 * - `startSilentServer()`: a proxy or a firewall that takes a connection and
 *   never answers it.
 */

import http from "node:http";
import net from "node:net";

export interface MiddleboxOptions {
  /** Close a connection that carried no bytes either way for this long. */
  idleCutMs?: number;
}

export interface MiddleboxStats {
  /** Connections taken from clients. */
  connections: number;
  /** Connections closed by `idleCutMs`. */
  cuts: number;
  /** Connections made silent by `blackholeAll()`. */
  blackholed: number;
}

export interface Middlebox {
  /** `ws://127.0.0.1:<port>`: point the client here instead of at the server. */
  readonly url: string;
  readonly stats: MiddleboxStats;
  /** Make every open connection silent, both ways, without closing it. */
  blackholeAll(): void;
  close(): Promise<void>;
}

interface Flow {
  client: net.Socket;
  upstream: net.Socket;
  last: number;
  silent: boolean;
  dead: boolean;
}

/** Start a middlebox in front of a local server on `port`. */
export async function startMiddlebox(port: number, options: MiddleboxOptions = {}): Promise<Middlebox> {
  const flows = new Set<Flow>();
  const stats: MiddleboxStats = { connections: 0, cuts: 0, blackholed: 0 };

  const end = (flow: Flow): void => {
    if (flow.dead) return;
    flow.dead = true;
    flows.delete(flow);
    flow.client.destroy();
    flow.upstream.destroy();
  };

  const tick = setInterval(() => {
    if (options.idleCutMs === undefined) return;
    const now = Date.now();
    for (const flow of flows) {
      if (flow.silent || flow.dead) continue;
      if (now - flow.last >= options.idleCutMs) {
        stats.cuts++;
        flow.client.resetAndDestroy();
        flow.upstream.resetAndDestroy();
        end(flow);
      }
    }
  }, 5);

  const server = net.createServer((client) => {
    stats.connections++;
    const upstream = net.connect(port, "127.0.0.1");
    const flow: Flow = { client, upstream, last: Date.now(), silent: false, dead: false };
    flows.add(flow);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    client.on("data", (chunk: Buffer) => {
      if (flow.silent || flow.dead) return;
      flow.last = Date.now();
      upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (flow.silent || flow.dead) return;
      flow.last = Date.now();
      client.write(chunk);
    });
    // A silent flow passes nothing, its closes included: that is what makes it
    // silent rather than closed.
    const close = (): void => {
      if (!flow.silent) end(flow);
    };
    client.on("close", close);
    upstream.on("close", close);
    client.on("error", close);
    upstream.on("error", close);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;

  return {
    url: `ws://127.0.0.1:${address.port}`,
    stats,
    blackholeAll() {
      for (const flow of flows) {
        if (flow.silent || flow.dead) continue;
        flow.silent = true;
        stats.blackholed++;
      }
    },
    async close() {
      clearInterval(tick);
      for (const flow of [...flows]) {
        flow.silent = false;
        end(flow);
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface ForwardProxy {
  /** `http://127.0.0.1:<port>`, as HTTPS_PROXY or HTTP_PROXY names a proxy. */
  readonly url: string;
  /** Every `host:port` a client asked this proxy to connect to, in order. */
  readonly targets: string[];
  close(): Promise<void>;
}

/** Start a proxy that opens a connection for each `CONNECT` it is sent. */
export async function startForwardProxy(): Promise<ForwardProxy> {
  const targets: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((_request, response) => {
    response.writeHead(405).end();
  });
  server.on("connect", (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const target = request.url ?? "";
    targets.push(target);
    const split = target.lastIndexOf(":");
    const upstream = net.connect(Number(target.slice(split + 1)), target.slice(0, split).replace(/^\[|\]$/g, ""), () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    }
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    targets,
    async close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface SilentServer {
  /** `ws://127.0.0.1:<port>` */
  readonly url: string;
  /** Connections it took. */
  connections(): number;
  close(): Promise<void>;
}

/** Start a server that takes every connection and never answers on it. */
export async function startSilentServer(): Promise<SilentServer> {
  let count = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    count++;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  return {
    url: `ws://127.0.0.1:${address.port}`,
    connections: () => count,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
