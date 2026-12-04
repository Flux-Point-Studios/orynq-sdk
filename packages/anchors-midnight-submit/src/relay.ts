import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { connect as tcp, type AddressInfo, type Socket } from "node:net";
import { connect as tls } from "node:tls";
import type { SourceEndpoints } from "@fluxpointstudios/orynq-sdk-anchors-midnight";

export interface WalletTransport {
  indexerHttpUrl: string;
  indexerWsUrl: string;
  // What in its URLs grants use of the credential: never to be logged.
  secrets: readonly string[];
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set(["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "content-length", "upgrade"]);
const forwardable = (headers: IncomingMessage["headers"]) =>
  Object.fromEntries(Object.entries(headers).filter(([name, v]) => !HOP_BY_HOP.has(name) && typeof v === "string") as Array<[string, string]>);

/** The largest indexer request or answer body the relay carries. */
export const RELAY_MAX_BODY_BYTES = 64 * 1024 * 1024;
/** How long the relay waits for an indexer's whole answer by default. */
export const RELAY_TIMEOUT_MS = 60_000;

// A stream's bytes, or undefined once they pass RELAY_MAX_BODY_BYTES, when the rest is cancelled unread.
async function bounded(stream: ReadableStream<Uint8Array> | null): Promise<Buffer | undefined> {
  if (stream === null) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.length;
    if (size > RELAY_MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(read.value);
  }
  return Buffer.concat(chunks);
}

// The wallet SDK's indexer clients take a bare URL and echo it into their errors, so a
// credential cannot ride in the URL. This loopback relay adds the source's credential headers
// to every indexer query and WebSocket upgrade instead; its URLs carry only a random path
// prefix, which keeps other local accounts from borrowing the credential while it runs. It
// carries request and answer bodies of at most RELAY_MAX_BODY_BYTES. At peak a request holds
// about four times that for its body (the chunks, their joined copy and fetch's two copies) and
// two to two and a half times for its answer, and nothing bounds the total across concurrent
// requests. It answers 502 when an indexer's whole answer takes longer than `timeoutMs`, a
// whole number of milliseconds from 1 to 2^31 - 1, the longest Node's timers wait.
export async function credentialRelay(endpoints: SourceEndpoints, timeoutMs = RELAY_TIMEOUT_MS): Promise<WalletTransport> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) {
    throw new RangeError(`credentialRelay timeoutMs must be a whole number of milliseconds from 1 to ${2 ** 31 - 1}`);
  }
  if (Object.keys(endpoints.headers).length === 0) {
    return { indexerHttpUrl: endpoints.indexer, indexerWsUrl: endpoints.indexerWs, secrets: [], close: async () => undefined };
  }
  const prefix = `/${randomBytes(16).toString("hex")}`;
  const http = `${prefix}/graphql`;
  const ws = `${prefix}/graphql/ws`;
  const sockets = new Set<Socket>();

  const server = createServer((req, res) => {
    if (req.url !== http) return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= RELAY_MAX_BODY_BYTES) chunks.push(c);
    });
    req.on("end", () => {
      if (size > RELAY_MAX_BODY_BYTES) return void res.writeHead(413).end(`request body exceeds ${RELAY_MAX_BODY_BYTES} bytes`);
      // A redirect would carry the credential headers to wherever it points: none is followed.
      // The listeners' closures hold `chunks` for the whole exchange, so they are emptied once joined.
      fetch(endpoints.indexer, {
        method: req.method ?? "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { ...forwardable(req.headers), ...endpoints.headers },
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks.splice(0)) }),
      })
        .then(async (upstream) => {
          // The whole answer is read before any of it is relayed, so an upstream that fails partway
          // through still gets a 502 rather than a second set of headers.
          const body = await bounded(upstream.body);
          if (body === undefined) return void res.writeHead(502).end(`${endpoints.operator} indexer answer exceeds ${RELAY_MAX_BODY_BYTES} bytes`);
          res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" }).end(body);
        })
        .catch((error: Error) => {
          if (res.headersSent) res.destroy();
          else res.writeHead(502).end(`${endpoints.operator} indexer unreachable: ${error.name}`);
        });
    });
  });

  server.on("upgrade", (req: IncomingMessage, client: Socket, head: Buffer) => {
    if (req.url !== ws) return void client.end("HTTP/1.1 404 Not Found\r\n\r\n");
    const target = new URL(endpoints.indexerWs);
    const secure = target.protocol === "wss:";
    const port = Number(target.port || (secure ? 443 : 80));
    const upstream = secure ? tls({ host: target.hostname, port, servername: target.hostname }) : tcp(port, target.hostname);
    sockets.add(client).add(upstream);
    const headers = { ...forwardable(req.headers), upgrade: "websocket", connection: "Upgrade", host: target.host, ...endpoints.headers };
    upstream.on(secure ? "secureConnect" : "connect", () => {
      upstream.write(`GET ${target.pathname}${target.search} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    upstream.on("error", end).on("close", end);
    client.on("error", end).on("close", end);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    indexerHttpUrl: `http://127.0.0.1:${port}${http}`,
    indexerWsUrl: `ws://127.0.0.1:${port}${ws}`,
    secrets: [prefix.slice(1)],
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
