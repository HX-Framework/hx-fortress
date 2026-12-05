// The connection to the control plane on networks nobody chose, through the
// simulated networks of ../network-middlebox: a link that goes silent without
// a close is noticed and dialled again, pings keep a quiet connection through
// a network that closes idle ones, an opening that hangs is given up, and the
// proxy the host's environment names is used. Times are milliseconds where
// the real clocks are seconds.

import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";

import { SUPPORTED_PROTOCOL_VERSION, WsCloudConnection, type WsCloudConnectionDeps } from "../../src/cloud/connection";
import type { CloudCredential } from "../../src/cloud/credentials";
import { bypassesProxy, proxyFor } from "../../src/cloud/proxy";
import type { FortressConfig } from "../../src/host/types";
import { FakeHub } from "../fake-hub";
import { startForwardProxy, startMiddlebox, startSilentServer } from "../network-middlebox";

const CRED: CloudCredential = { orgId: "test-org", fortressId: "fortress-1", credential: "cred-1" };
const CONFIG: FortressConfig = {
  schemaVersion: 1,
  cloud: { url: "" },
  gateway: { publicUrl: "http://localhost:8787" },
  modules: { enabled: [] },
};
// The heartbeat is pushed out of the way, so that only the pings and the
// deadline keep the link honest.
const FAST = {
  heartbeatMs: 60_000,
  pingMs: 50,
  deadAfterMs: 400,
  handshakeMs: 200,
  reconnectMinMs: 20,
  reconnectMaxMs: 100,
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function connection(url: string, extra: Partial<WsCloudConnectionDeps> = {}) {
  const errors: string[] = [];
  const conn = new WsCloudConnection({
    dispatcher: {
      async dispatch() {
        return undefined;
      },
    },
    credentialStore: {
      async load() {
        return CRED;
      },
      async save() {},
    },
    logger: { error: (message) => errors.push(message) },
    identity: { version: "0.0.0-test", protocolVersion: SUPPORTED_PROTOCOL_VERSION },
    env: {},
    ...FAST,
    ...extra,
  });
  cleanups.push(() => conn.close());
  return { conn, errors, open: () => conn.open({ ...CONFIG, cloud: { url } }) };
}

async function hub(): Promise<FakeHub> {
  const started = await FakeHub.create();
  cleanups.push(() => started.stop());
  return started;
}

const hellos = (from: FakeHub): number => from.received().filter((frame) => frame.t === "hello").length;
const portOf = (url: string): number => Number(new URL(url).port);

describe("the connection to the control plane, on networks nobody chose", () => {
  test("a link that goes silent without a close is noticed and dialled again", async () => {
    const controlPlane = await hub();
    const box = await startMiddlebox(portOf(controlPlane.url));
    cleanups.push(() => box.close());
    const { open, errors } = connection(box.url);
    await open();
    expect(hellos(controlPlane)).toBe(1);

    box.blackholeAll();
    await Bun.sleep(1_000);

    expect(box.stats.blackholed).toBe(1);
    expect(hellos(controlPlane)).toBeGreaterThanOrEqual(2);
    expect(errors.some((line) => line.includes("nothing was heard from the control plane"))).toBe(true);
  });

  test("a quiet connection outlives a network that closes idle connections", async () => {
    const controlPlane = await hub();
    const box = await startMiddlebox(portOf(controlPlane.url), { idleCutMs: 250 });
    cleanups.push(() => box.close());
    const { open } = connection(box.url);
    await open();

    await Bun.sleep(1_000);

    expect(box.stats.cuts).toBe(0);
    expect(hellos(controlPlane)).toBe(1);
  });

  test("an opening that hangs is given up and dialled again", async () => {
    const silent = await startSilentServer();
    cleanups.push(() => silent.close());
    const { open, errors } = connection(silent.url);
    // The first attempt never opens, so `open` does not settle: the dials
    // after it are what this test watches.
    void open().catch(() => {});

    await Bun.sleep(1_000);

    expect(silent.connections()).toBeGreaterThanOrEqual(2);
    expect(errors.some((line) => line.includes("did not open within"))).toBe(true);
  });

  test("a start whose first opening hangs completes when a later dial connects", async () => {
    const controlPlane = await hub();
    // The first connection is taken and never answered; the ones after it
    // reach the control plane.
    let accepted = 0;
    const sockets = new Set<net.Socket>();
    const gate = net.createServer((client) => {
      accepted++;
      sockets.add(client);
      client.on("error", () => {});
      if (accepted === 1) return;
      const upstream = net.connect(portOf(controlPlane.url), "127.0.0.1");
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    });
    await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          gate.close(() => resolve());
        }),
    );
    const { conn, open } = connection(`ws://127.0.0.1:${(gate.address() as net.AddressInfo).port}`);

    // Before, the start waited on its first attempt for good.
    await open();

    expect(conn.state()).toBe("connected");
    expect(accepted).toBeGreaterThanOrEqual(2);
    expect(hellos(controlPlane)).toBe(1);
  });

  test("the connection goes through the proxy that the environment names", async () => {
    const controlPlane = await hub();
    const proxy = await startForwardProxy();
    cleanups.push(() => proxy.close());
    const { open } = connection(controlPlane.url, { env: { HTTP_PROXY: proxy.url } });
    await open();

    expect(proxy.targets).toEqual([`127.0.0.1:${portOf(controlPlane.url)}`]);
    expect(hellos(controlPlane)).toBe(1);
  });

  test("a host that NO_PROXY names is reached directly", async () => {
    const controlPlane = await hub();
    const proxy = await startForwardProxy();
    cleanups.push(() => proxy.close());
    const { open } = connection(controlPlane.url, {
      env: { HTTP_PROXY: proxy.url, NO_PROXY: "localhost,127.0.0.1" },
    });
    await open();

    expect(proxy.targets).toEqual([]);
    expect(hellos(controlPlane)).toBe(1);
  });
});

describe("proxyFor", () => {
  test("an https or wss address takes HTTPS_PROXY, an http or ws one HTTP_PROXY", () => {
    const env = { HTTPS_PROXY: "http://secure-proxy:3128", HTTP_PROXY: "http://plain-proxy:3128" };
    expect(proxyFor("wss://control.example/v1/connection", env)).toBe("http://secure-proxy:3128");
    expect(proxyFor("https://control.example/", env)).toBe("http://secure-proxy:3128");
    expect(proxyFor("ws://control.example/v1/connection", env)).toBe("http://plain-proxy:3128");
  });

  test("reads the lower-case names, and an empty value counts as unset", () => {
    expect(proxyFor("wss://control.example/", { https_proxy: "http://proxy:3128" })).toBe("http://proxy:3128");
    expect(proxyFor("wss://control.example/", { HTTPS_PROXY: " ", https_proxy: "http://proxy:3128" })).toBe(
      "http://proxy:3128",
    );
    expect(proxyFor("wss://control.example/", { HTTP_PROXY: "http://proxy:3128" })).toBeUndefined();
    expect(proxyFor("wss://control.example/", {})).toBeUndefined();
  });

  test("NO_PROXY keeps a host, its subdomains and a port off the proxy", () => {
    const env = { HTTPS_PROXY: "http://proxy:3128" };
    expect(proxyFor("wss://control.example/", { ...env, NO_PROXY: "*" })).toBeUndefined();
    expect(proxyFor("wss://control.example/", { ...env, NO_PROXY: "other.example, control.example" })).toBeUndefined();
    expect(proxyFor("wss://a.control.example/", { ...env, no_proxy: ".control.example" })).toBeUndefined();
    expect(proxyFor("wss://a.control.example/", { ...env, NO_PROXY: "control.example" })).toBeUndefined();
    expect(proxyFor("wss://xcontrol.example/", { ...env, NO_PROXY: "control.example" })).toBe("http://proxy:3128");
    expect(proxyFor("wss://control.example/", { ...env, NO_PROXY: "control.example:443" })).toBeUndefined();
    expect(proxyFor("wss://control.example/", { ...env, NO_PROXY: "control.example:8443" })).toBe(
      "http://proxy:3128",
    );
  });

  test("an address that cannot be read connects directly", () => {
    expect(proxyFor("not an address", { HTTPS_PROXY: "http://proxy:3128" })).toBeUndefined();
  });

  test("bypassesProxy reads bracketed addresses", () => {
    expect(bypassesProxy(new URL("wss://[::1]:9443/"), "[::1]:9443")).toBe(true);
    expect(bypassesProxy(new URL("wss://[::1]:9443/"), "[::1]")).toBe(true);
    expect(bypassesProxy(new URL("wss://[::1]:9443/"), "[::1]:443")).toBe(false);
  });
});
