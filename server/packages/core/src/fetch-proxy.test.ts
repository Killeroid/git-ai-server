import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";

const run = promisify(execFile);

// 09 section 10.8 TS12 item 1: on the pinned Node patch, `fetch` honours HTTPS_PROXY and NO_PROXY only when
// NODE_USE_ENV_PROXY=1. The api and worker images rely on it for the egress proxy (09 section 10 G38).
const FETCH_SCRIPT = 'fetch("https://example.invalid/").then(() => undefined, () => undefined);';

let proxy: Server | undefined;

afterEach(() => {
  proxy?.close();
  proxy = undefined;
});

/** Starts a listener that records the CONNECT target of every request and then drops the connection. */
async function startProxy(connects: string[]): Promise<string> {
  const server = createServer();
  server.on("connect", (req, socket) => {
    connects.push(req.url ?? "");
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  proxy = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo; // eslint-disable-line @typescript-eslint/no-unsafe-type-assertion -- listening on a TCP port, so address() is an AddressInfo
  return `http://127.0.0.1:${String(port)}`;
}

async function fetchWithEnv(extra: Record<string, string>): Promise<void> {
  await run(process.execPath, ["-e", FETCH_SCRIPT], {
    env: { PATH: process.env.PATH ?? "", NODE_OPTIONS: "--disable-warning=UNDICI-EHPA", ...extra },
    timeout: 20000,
  });
}

it("fetch_uses_https_proxy_with_node_use_env_proxy", { timeout: 30000 }, async () => {
  const connects: string[] = [];
  const url = await startProxy(connects);
  await fetchWithEnv({ NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: url });
  expect(connects).toEqual(["example.invalid:443"]);
});

it("fetch_ignores_https_proxy_without_node_use_env_proxy", { timeout: 30000 }, async () => {
  const connects: string[] = [];
  const url = await startProxy(connects);
  await fetchWithEnv({ HTTPS_PROXY: url });
  expect(connects).toEqual([]);
});

it("fetch_honours_no_proxy", { timeout: 30000 }, async () => {
  const connects: string[] = [];
  const url = await startProxy(connects);
  await fetchWithEnv({ NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: url, NO_PROXY: "example.invalid" });
  expect(connects).toEqual([]);
});
