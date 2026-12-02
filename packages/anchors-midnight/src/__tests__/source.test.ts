import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as L9 from "@midnightntwrk/ledger-v9";
import { verifyFinality } from "../grandpa.js";
import { toHex } from "../scale.js";
import { blockfrostEndpoints, contractStateOnNode, finalityRpc, midnightSource, oneamEndpoints, sourceEndpoints } from "../source.js";
import { syntheticChain } from "./grandpa-chain.js";
import { ledgerNode, type NodeVersion } from "./ledger-node.js";

// The shape of a Blockfrost project id: a lowercase prefix, then 32 letters and digits.
const TOKEN = "mainnetSECRETtoken0123456789abcdefABCDE";

// A node and indexer that answer from `handlers`, and echo every request header back in their
// error bodies, the way a misconfigured proxy might. Like rpc.mainnet.midnight.network's proxy,
// they refuse a request body over 8 KiB with 403.
const MAX_BODY = 8192;
let server: Server;
let base = "";
const seen: Array<{ url: string; headers: IncomingMessage["headers"]; body: unknown; bytes: number }> = [];
type Answer = { status?: number; json?: unknown; text?: string };
let handler: (body: any) => Answer | Promise<Answer> = () => ({ status: 404 });
beforeAll(async () => {
  server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", async () => {
      const bytes = Buffer.byteLength(data);
      if (bytes > MAX_BODY) {
        res.writeHead(403, { "content-type": "text/html" });
        return res.end("<html><head><title>403 Forbidden</title></head></html>");
      }
      const body = data ? JSON.parse(data) : undefined;
      seen.push({ url: req.url ?? "", headers: req.headers, body, bytes });
      const out = await handler(body);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(out.text ?? JSON.stringify(out.json ?? { echoed: req.headers }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const source = () => midnightSource({ operator: "test", indexer: `${base}/indexer`, indexerWs: "ws://127.0.0.1:1/ws", node: `${base}/node`, headers: { project_id: TOKEN } });
const failure = async (p: Promise<unknown>) => (await p.then(() => "resolved", (e: Error) => e.message)) as string;

describe("midnightSource", () => {
  it.each([false, true])("retains only the numeric transaction refusal through a redacted source (batch=%s)", async batch => {
    const answer = (b: any) => ({ jsonrpc: "2.0", id: b.id, error: { code: 1010, message: TOKEN, data: "Custom error: 104" } });
    handler = b => ({ json: batch ? b.map(answer) : answer(b) });
    const node = source().node;
    const error = await (batch ? node.batch([["author_submitExtrinsic", ["0x00"]]]) : node.call("author_submitExtrinsic", ["0x00"])).catch((e: unknown) => e);
    expect(error).toMatchObject({ method: "author_submitExtrinsic", code: 1010, transactionError: 104 });
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect((error as Error).message).not.toContain("Custom error");
  });
  it.each(["Custom error: 104\n", "Custom error: 104 secret", "Custom error: 0104", "Custom error: 256", TOKEN])("does not retain noncanonical transaction error data (%s)", async data => {
    handler = b => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: 1010, message: TOKEN, data } } });
    const error = await source().node.call("author_submitExtrinsic", ["0x00"]).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 1010 });
    expect((error as { transactionError?: number }).transactionError).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain(data);
  });
  it("calls node JSON-RPC with the credential in a header, never in the URL", async () => {
    handler = (b) => ({ json: { jsonrpc: "2.0", id: b.id, result: "Midnight Mainnet" } });
    expect(await source().node.call("system_chain")).toBe("Midnight Mainnet");
    const last = seen.at(-1)!;
    expect(last.url).toBe("/node");
    expect(last.headers.project_id).toBe(TOKEN);
    expect(last.body).toMatchObject({ jsonrpc: "2.0", method: "system_chain", params: [] });
  });

  it("sends a batch as one request and returns the answers in request order", async () => {
    handler = (b) => ({ json: [...b].reverse().map((c: any) => ({ jsonrpc: "2.0", id: c.id, result: c.params[0] * 2 })) });
    const before = seen.length;
    expect(await source().node.batch([["double", [1]], ["double", [2]], ["double", [3]]])).toEqual([2, 4, 6]);
    expect(seen.length - before).toBe(1);
  });

  it("refuses a batch answer that misses a request or carries an error", async () => {
    handler = (b) => ({ json: b.slice(1).map((c: any) => ({ jsonrpc: "2.0", id: c.id, result: 1 })) });
    expect(await failure(source().node.batch([["a", []], ["b", []]]))).toMatch(/test node: no answer to a/);
    handler = (b) => ({ json: b.map((c: any) => ({ jsonrpc: "2.0", id: c.id, error: { code: -32000, message: "boom" } })) });
    expect(await failure(source().node.batch([["a", []]]))).toMatch(/test node: a failed \(code -32000\)/);
  });

  it("refuses a batch at its first failed request in request order, with that request's method and JSON-RPC error code", async () => {
    const errors: Record<string, unknown> = { b: { code: -32602, message: "Unable to get requested contract state" }, c: { code: -32000, message: "boom" } };
    handler = (b) => ({ json: [...b].reverse().map((c: any) => ({ jsonrpc: "2.0", id: c.id, ...(c.method in errors ? { error: errors[c.method] } : { result: 1 }) })) });
    const refused = await source().node.batch([["a", []], ["b", []], ["c", []]]).catch((e: unknown) => e);
    expect(refused).toMatchObject({ method: "b", code: -32602, message: "test node: b failed (code -32602)" });
    handler = (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: "no code" } });
    expect(await source().node.call("a").catch((e: unknown) => e)).toMatchObject({ method: "a", code: undefined });
  });

  it("never lets the credential into an error, from a status, a JSON-RPC error or a body that echoes it", async () => {
    handler = () => ({ status: 500, text: `upstream refused project_id=${TOKEN}` });
    const fromStatus = await failure(source().node.call("system_chain"));
    handler = (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: 1, message: `bad key ${TOKEN}` } } });
    const fromRpc = await failure(source().node.call("system_chain"));
    handler = () => ({ status: 403 });
    const fromEcho = await failure(source().indexer.transactions("ab".repeat(32)));
    for (const message of [fromStatus, fromRpc, fromEcho]) {
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain(TOKEN.slice(8, 24));
    }
  });

  it("redacts an echoed credential before applying diagnostic byte limits", async () => {
    handler = () => ({ status: 500, text: "x".repeat(284) + TOKEN });
    const status = await failure(source().node.call("system_chain"));
    handler = () => ({ text: "x".repeat(104) + TOKEN });
    const nonJson = await failure(source().node.call("system_chain"));
    handler = () => ({ json: { errors: [{ message: "x".repeat(270) + TOKEN }] } });
    const graphql = await failure(source().indexer.head());
    for (const message of [status, nonJson, graphql]) {
      expect(message).toContain("<redacted>");
      expect(message).not.toContain(TOKEN.slice(0, 12));
    }
  });

  it("asks the indexer for a transaction by hash with GraphQL variables and maps what it returns", async () => {
    handler = (b) => ({
      json: {
        data: {
          transactions: [
            {
              __typename: "RegularTransaction",
              hash: b.variables.hash,
              raw: "00ff",
              block: { height: 7, hash: "cd".repeat(32), timestamp: 1791124488001 },
              transactionResult: { status: "SUCCESS" },
              contractActions: [{ __typename: "ContractCall", address: "ef".repeat(32), state: "0102", entryPoint: "anchor" }],
            },
          ],
        },
      },
    });
    const [tx] = await source().indexer.transactions("ab".repeat(32));
    expect(tx).toEqual({
      hash: "ab".repeat(32),
      raw: "00ff",
      block: { height: 7, hash: "cd".repeat(32), timestamp: 1791124488001 },
      status: "SUCCESS",
      contractActions: [{ kind: "ContractCall", address: "ef".repeat(32), state: "0102", entryPoint: "anchor" }],
    });
    expect(seen.at(-1)!.body).toMatchObject({ variables: { hash: "ab".repeat(32) } });
    expect((seen.at(-1)!.body as { query: string }).query).not.toContain("ab".repeat(32));
  });

  it("refuses to ask the indexer about anything but a 32-byte hash", async () => {
    expect(await failure(source().indexer.transactions('"){ __schema { types { name } } }'))).toMatch(/must be 64 lowercase hex/);
  });

  it("finalityRpc batches grandpa_proveFinality and chain_getHeader through the node", async () => {
    handler = (b) => ({ json: b.map((c: any) => ({ jsonrpc: "2.0", id: c.id, result: c.method === "grandpa_proveFinality" ? (c.params[0] === 2 ? null : "0x0a0b") : { number: "0x1" } })) });
    const rpc = finalityRpc(source());
    expect(await rpc.proveFinality([1, 2])).toEqual([new Uint8Array([10, 11]), null]);
    expect(await rpc.headers(["0x" + "aa".repeat(32)])).toEqual([{ number: "0x1" }]);
    expect(seen.at(-1)!.body).toMatchObject([{ method: "chain_getHeader", params: ["0x" + "aa".repeat(32)] }]);
  });

  it("keeps every request of a long finality walk within the 8 KiB body rpc.mainnet.midnight.network accepts", async () => {
    const chain = syntheticChain({ firstSetId: 1n, genesisEnd: 1000, setLengths: () => 300, setCount: 72 });
    const answer = async (c: { method: string; params: [never] }) => {
      if (c.method === "chain_getHeader") return (await chain.rpc.headers(c.params))[0];
      const [proof] = await chain.rpc.proveFinality(c.params);
      return proof ? `0x${toHex(proof)}` : null;
    };
    handler = async (b) => ({ json: await Promise.all(b.map(async (c: any) => ({ jsonrpc: "2.0", id: c.id, result: await answer(c) }))) });
    const before = seen.length;
    const r = await verifyFinality({ rpc: finalityRpc(source()), block: chain.block(chain.endOf(70) + 5), checkpoints: [chain.checkpoint(0)] });
    expect(r).toMatchObject({ finalized: true, setChanges: 71 });
    const sent = seen.slice(before);
    expect(Math.max(...sent.map((s) => (s.body as unknown[]).length))).toBeGreaterThan(1);
    expect(Math.max(...sent.map((s) => s.bytes))).toBeLessThanOrEqual(MAX_BODY);
  });
});

describe("contractStateOnNode", () => {
  const AT = "ef".repeat(32);
  const REGISTRY = "a3".repeat(32);
  const ABSENT = "cd".repeat(32);
  const STATE = "6d69646e696768743a636f6e7472616374";
  // A node whose ledger holds the registry in its best block and in AT, or only in its best block.
  const serve = (version: NodeVersion, blocks = [AT]) => {
    const node = ledgerNode({ blocks, contracts: (address) => (address === REGISTRY ? STATE : undefined), version });
    handler = (b) => ({ json: (Array.isArray(b) ? b : [b]).map((c: any) => ({ jsonrpc: "2.0", id: c.id, ...node.answer(c.method, c.params) })) });
  };
  const asked = (since: number) => seen.slice(since).map((r) => (r.body as Array<{ method: string; params: unknown[] }>).map((c) => [c.method, c.params]));

  it.each(["2.1.0", "1.0.400"] as const)("reads a contract's state, or null where none is, in one request behind the ledger's zswap root at the same block (node %s)", async (version) => {
    serve(version);
    const since = seen.length;
    expect(await contractStateOnNode(source(), REGISTRY, AT)).toBe(STATE);
    expect(await contractStateOnNode(source(), ABSENT, AT)).toBeNull();
    expect(await contractStateOnNode(source(), ABSENT)).toBeNull();
    expect(asked(since)).toEqual([
      [
        ["midnight_zswapStateRoot", [`0x${AT}`]],
        ["midnight_contractState", [REGISTRY, `0x${AT}`]],
      ],
      [
        ["midnight_zswapStateRoot", [`0x${AT}`]],
        ["midnight_contractState", [ABSENT, `0x${AT}`]],
      ],
      [
        ["midnight_zswapStateRoot", []],
        ["midnight_contractState", [ABSENT]],
      ],
    ]);
  });

  it("refuses to read a block whose ledger the node cannot read there, which node 2.1.0 answers as it answers an absent contract", async () => {
    serve("2.1.0", []);
    await expect(contractStateOnNode(source(), ABSENT, AT)).rejects.toThrow("test node: midnight_zswapStateRoot failed (code -32602)");
    await expect(contractStateOnNode(source(), REGISTRY, AT)).rejects.toThrow("midnight_zswapStateRoot failed (code -32602)");
  });

  it.each([null, [], [1], "0x00", new Array(33).fill(256), new Array(33).fill(0.5)])("never treats an invalid root as proof of absent contract: %j", async (root) => {
    handler = (b) => ({ json: [{ jsonrpc: "2.0", id: b[0].id, result: root }, { jsonrpc: "2.0", id: b[1].id, error: { code: -32602, message: "Unable to get requested contract state" } }] });
    await expect(contractStateOnNode(source(), ABSENT, AT)).rejects.toThrow("33-byte root");
  });

  it.each(["ContractNotPresent", "Invalid contract-state argument", "Unable to get requested contract state\nextra"])("fails closed on an unrecognized -32602 contract error even behind a valid root: %s", async (message) => {
    handler = (b) => ({ json: [{ jsonrpc: "2.0", id: b[0].id, result: new Array(33).fill(0) }, { jsonrpc: "2.0", id: b[1].id, error: { code: -32602, message } }] });
    await expect(contractStateOnNode(source(), ABSENT, AT)).rejects.toThrow(/midnight_contractState/);
  });

  it("refuses any other answer to the contract read: another error, or a result that is not a string", async () => {
    handler = (b) => ({ json: [{ jsonrpc: "2.0", id: b[0].id, result: Array.from({ length: 33 }, (_, i) => i) }, { jsonrpc: "2.0", id: b[1].id, error: { code: -32603, message: "Internal error" } }] });
    await expect(contractStateOnNode(source(), REGISTRY, AT)).rejects.toThrow("test node: midnight_contractState failed (code -32603)");
    for (const answer of [{ result: null }, {}, { result: 7 }]) {
      handler = (b) => ({ json: [{ jsonrpc: "2.0", id: b[0].id, result: Array.from({ length: 33 }, (_, i) => i) }, { jsonrpc: "2.0", id: b[1].id, ...answer }] });
      await expect(contractStateOnNode(source(), ABSENT, AT)).rejects.toThrow("test node: midnight_contractState answered something other than a string");
    }
  });
});

describe("blockfrostEndpoints", () => {
  const dir = mkdtempSync(join(tmpdir(), "orynq-blockfrost-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads the project id from a file only its owner can read and names Blockfrost's Midnight hosts", () => {
    const file = join(dir, "mainnet.project_id");
    writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
    const e = blockfrostEndpoints("mainnet", file);
    expect(e).toEqual({
      operator: "blockfrost",
      indexer: "https://midnight-mainnet.blockfrost.io/api/v0",
      indexerWs: "wss://midnight-mainnet.blockfrost.io/api/v0/ws",
      node: "https://rpc.midnight-mainnet.blockfrost.io",
      headers: { project_id: TOKEN },
    });
    expect(blockfrostEndpoints("preprod", file).node).toBe("https://rpc.midnight-preprod.blockfrost.io");
  });

  it("refuses a file holding anything but a project id, so no other secret is ever sent as one", () => {
    const secrets = {
      "author.key": `${"8a".repeat(32)}\n`,
      "mnemonic.txt": "abandon ability able about above absent absorb abstract absurd abuse access accident\n",
      "user-key.json": JSON.stringify({ format: "orynq-midnight-user-key/v1", authorSecret: "8a".repeat(32), saltKey: "4c".repeat(32) }),
      "short.project_id": "mainnetSECRET\n",
    };
    for (const [name, content] of Object.entries(secrets)) {
      const file = join(dir, name);
      writeFileSync(file, content, { mode: 0o600 });
      let message = "";
      try {
        blockfrostEndpoints("mainnet", file);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toBe(`${file} does not hold a Blockfrost project id: a lowercase prefix, then 32 letters and digits`);
    }
  });

  it("refuses a project id file group or others can read, without echoing it", () => {
    const file = join(dir, "open.project_id");
    writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
    chmodSync(file, 0o644);
    let message = "";
    try {
      blockfrostEndpoints("mainnet", file);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/open\.project_id can be read or written by group or others/);
    expect(message).not.toContain(TOKEN.slice(4, 20));
  });
});

describe("oneamEndpoints", () => {
  const dir = mkdtempSync(join(tmpdir(), "orynq-oneam-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const SESSION = "0f4c2a9e-5b1d-4c3e-9a7f-2d6b8e1c0a53";
  const sessionFile = (name: string, value: unknown, mode = 0o600) => {
    const file = join(dir, name);
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode });
    chmodSync(file, mode);
    return file;
  };

  it("reads a typed session from an owner-only file and names 1AM's hosts for the network", () => {
    const file = sessionFile("preprod.json", { format: "orynq-oneam-read-session/v1", token: SESSION });
    expect(oneamEndpoints("preprod", file)).toEqual({
      operator: "1am",
      indexer: "https://api-preprod.1am.xyz/api/v4/graphql",
      indexerWs: "wss://api-preprod.1am.xyz/api/v4/graphql/ws",
      node: "https://api-preprod.1am.xyz/rpc/midnight",
      headers: { "X-Session-Token": SESSION },
    });
    expect(oneamEndpoints("mainnet", file).node).toBe("https://api.1am.xyz/rpc/midnight");
  });

  it("refuses anything but a typed session, without echoing it", () => {
    const cases: Record<string, unknown> = {
      "bare.session": SESSION,
      "format.json": { format: "orynq-oneam-read-session/v2", token: SESSION },
      "extra.json": { format: "orynq-oneam-read-session/v1", token: SESSION, address: "mn_addr_preprod1" },
      "token.json": { format: "orynq-oneam-read-session/v1", token: `${SESSION} ` },
      "mnemonic.json": { format: "orynq-oneam-read-session/v1", token: "abandon ability able about above absent absorb abstract" },
    };
    for (const [name, value] of Object.entries(cases)) {
      const file = sessionFile(name, value);
      let message = "";
      try { oneamEndpoints("preprod", file); } catch (e) { message = (e as Error).message; }
      expect(message).toBe(`${file} does not hold a 1AM session: {"format":"orynq-oneam-read-session/v1","token":"<uuid>"}`);
      expect(message).not.toContain(SESSION.slice(9, 23));
    }
  });

  it("refuses a session file group or others can read", () => {
    const file = sessionFile("open.json", { format: "orynq-oneam-read-session/v1", token: SESSION }, 0o640);
    expect(() => oneamEndpoints("preprod", file)).toThrow(/open\.json can be read or written by group or others/);
  });

  it("sends the session only as its header, and redacts it from every error", async () => {
    const file = sessionFile("live.json", { format: "orynq-oneam-read-session/v1", token: SESSION });
    const e = { ...oneamEndpoints("preprod", file), indexer: `${base}/api/v4/graphql`, node: `${base}/rpc/midnight` };
    seen.length = 0;
    handler = () => ({ status: 401, text: `bad session ${SESSION}` });
    const s = midnightSource(e);
    const message = await s.node.call("system_chain").then(() => "", (error: Error) => error.message);
    expect(message).toBe("1am node: HTTP 401: <redacted>");
    expect(seen[0]!.url).toBe("/rpc/midnight");
    expect(seen[0]!.headers["x-session-token"]).toBe(SESSION);
  });
});

describe("sourceEndpoints: a source from a Blockfrost project id file or from an indexer and node URL", () => {
  const dir = mkdtempSync(join(tmpdir(), "orynq-endpoints-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a project id file gives Blockfrost's endpoints for the network", () => {
    const file = join(dir, "preprod.project_id");
    writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
    expect(sourceEndpoints("preprod", { blockfrostProjectIdFile: file })).toEqual(blockfrostEndpoints("preprod", file));
  });

  it("an indexer and a node URL give an unauthenticated source the node and indexer answer through", async () => {
    const e = sourceEndpoints("mainnet", { indexer: `${base}/api/v3/graphql/`, node: `${base}/rpc` })!;
    expect(e).toEqual({ operator: new URL(base).host, indexer: `${base}/api/v3/graphql`, indexerWs: `${base.replace("http", "ws")}/api/v3/graphql/ws`, node: `${base}/rpc`, headers: {} });
    expect(sourceEndpoints("mainnet", { indexer: "https://indexer.example/api", node: "https://node.example" })!.indexerWs).toBe("wss://indexer.example/api/ws");
    seen.length = 0;
    handler = (b) => ({ json: b.query ? { data: { block: { height: 7, hash: "ab".repeat(32), timestamp: 1 } } } : { jsonrpc: "2.0", id: b.id, result: "Midnight Mainnet" } });
    const s = midnightSource(e);
    expect(await s.node.call("system_chain")).toBe("Midnight Mainnet");
    expect(await s.indexer.head()).toEqual({ height: 7, hash: "ab".repeat(32), timestamp: 1 });
    expect(seen.map((r) => r.url)).toEqual(["/rpc", "/api/v3/graphql"]);
  });

  it("is null with neither, and refuses both, half a pair, and a URL that is not http or https", () => {
    const file = join(dir, "both.project_id");
    writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
    expect(sourceEndpoints("mainnet", {})).toBeNull();
    const cases: Array<[Parameters<typeof sourceEndpoints>[1], RegExp]> = [
      [{ blockfrostProjectIdFile: file, indexer: `${base}/i`, node: `${base}/n` }, /a Blockfrost project id file or an indexer and node URL, not both/],
      [{ indexer: `${base}/i` }, /an indexer URL needs a node URL, and a node URL an indexer URL/],
      [{ node: `${base}/n` }, /an indexer URL needs a node URL, and a node URL an indexer URL/],
      [{ indexer: "file:///etc/passwd", node: `${base}/n` }, /the indexer URL must be http or https/],
      [{ indexer: `${base}/i`, node: "not a url" }, /the node URL must be http or https/],
    ];
    for (const [config, expected] of cases) expect(() => sourceEndpoints("mainnet", config)).toThrow(expected);
  });
});

// A WebSocket that plays the indexer's side of graphql-transport-ws from a script.
class ScriptedSocket {
  static last: ScriptedSocket;
  static script: (socket: ScriptedSocket, message: { type: string; id?: string; payload?: any }) => void = () => {};
  readonly sent: Array<{ type: string; id?: string; payload?: any }> = [];
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: ((e: { message?: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  closed = false;
  constructor(
    readonly url: string,
    readonly init: { protocols: string[]; headers: Record<string, string> },
  ) {
    ScriptedSocket.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) {
    const message = JSON.parse(data);
    this.sent.push(message);
    queueMicrotask(() => ScriptedSocket.script(this, message));
  }
  emit(message: unknown) {
    this.emitRaw(JSON.stringify(message));
  }
  emitRaw(data: string) {
    this.onmessage?.({ data });
  }
  close() {
    this.closed = true;
  }
}

describe("midnightSource's indexer subscription", () => {
  const action = (height: number, id: number) => ({ transaction: { id, hash: `${String(id).padStart(2, "0")}`.repeat(32), raw: "00ff", block: { height, hash: "cd".repeat(32) } } });
  const withSockets = async <T>(script: typeof ScriptedSocket.script, run: () => Promise<T>) => {
    const original = globalThis.WebSocket;
    ScriptedSocket.script = script;
    (globalThis as { WebSocket: unknown }).WebSocket = ScriptedSocket;
    try {
      return await run();
    } finally {
      (globalThis as { WebSocket: unknown }).WebSocket = original;
    }
  };
  const src = () => midnightSource({ operator: "test", indexer: `${base}/indexer`, indexerWs: "ws://127.0.0.1:1/ws", node: `${base}/node`, headers: { project_id: TOKEN } });

  it("subscribes with the credential in a header, never in the URL, and yields actions in order until closed", async () => {
    const got = await withSockets(
      (socket, m) => {
        if (m.type === "connection_init") socket.emit({ type: "connection_ack" });
        if (m.type === "subscribe") for (const [h, id] of [[10, 1], [12, 2], [15, 3]]) socket.emit({ id: m.id, type: "next", payload: { data: { contractActions: action(h!, id!) } } });
      },
      async () => {
        const out = [];
        const actions = src().indexer.contractActions("ef".repeat(32), 10);
        for await (const a of actions) {
          out.push(a);
          if (out.length === 2) break;
        }
        return out;
      },
    );
    expect(got).toEqual([
      { txHash: "01".repeat(32), transactionId: 1, raw: "00ff", block: { height: 10, hash: "cd".repeat(32) } },
      { txHash: "02".repeat(32), transactionId: 2, raw: "00ff", block: { height: 12, hash: "cd".repeat(32) } },
    ]);
    const socket = ScriptedSocket.last;
    expect(socket.url).toBe("ws://127.0.0.1:1/ws");
    expect(socket.init).toEqual({ protocols: ["graphql-transport-ws"], headers: { project_id: TOKEN } });
    expect(socket.sent[1]).toMatchObject({ type: "subscribe", payload: { variables: { address: "ef".repeat(32), height: 10 } } });
    expect(socket.sent.at(-1)).toMatchObject({ type: "complete" });
    expect(socket.closed).toBe(true);
  });

  it("rejects with the indexer's error, redacted, and refuses an address that is not 32 bytes", async () => {
    const message = await withSockets(
      (socket, m) => {
        if (m.type === "connection_init") socket.emit({ type: "connection_ack" });
        if (m.type === "subscribe") socket.emit({ id: m.id, type: "error", payload: [{ message: `rate limited for ${TOKEN}` }] });
      },
      async () => failure((async () => {
        for await (const _ of src().indexer.contractActions("ef".repeat(32), 1)) void _;
      })()),
    );
    expect(message).toMatch(/test indexer subscription: GraphQL error response: <redacted>/);
    expect(ScriptedSocket.last.closed).toBe(true);
    expect(await failure((async () => {
      for await (const _ of src().indexer.contractActions("zz", 1)) void _;
    })())).toMatch(/must be 64 lowercase hex/);
  });

  // Node reports a throw from a WebSocket handler as an uncaught exception, which ends the
  // process, so every frame an untrusted indexer can send must end in the iterator instead.
  it("rejects, redacted, on a next frame carrying GraphQL errors, a frame that is not JSON, or one without a transaction", async () => {
    const frames: Array<[string, RegExp]> = [
      [JSON.stringify({ id: "1", type: "next", payload: { data: null, errors: [{ message: `upstream timeout for ${TOKEN}` }] } }), /test indexer subscription: GraphQL error response: <redacted>/],
      [`not json ${TOKEN}`, /test indexer subscription: a frame is not JSON/],
      [JSON.stringify({ id: "1", type: "next", payload: { data: { contractActions: { transaction: null } } } }), /test indexer subscription: a next frame carries no transaction/],
    ];
    for (const [frame, expected] of frames) {
      const message = await withSockets(
        (socket, m) => {
          if (m.type === "connection_init") socket.emit({ type: "connection_ack" });
          if (m.type === "subscribe") socket.emitRaw(frame);
        },
        async () => failure((async () => {
          for await (const _ of src().indexer.contractActions("ef".repeat(32), 1)) void _;
        })()),
      );
      expect(message).toMatch(expected);
      expect(message).not.toContain(TOKEN);
      expect(ScriptedSocket.last.closed).toBe(true);
    }
  });

  it("reads the indexer's head block and a contract's newest action over HTTP", async () => {
    handler = (b) =>
      b.query.includes("contract(")
        ? { json: { data: { contract: { actions: [{ transaction: { id: 9, block: { height: 70 } } }] } } } }
        : { json: { data: { block: { height: 99, hash: "ab".repeat(32), timestamp: 1791124488001 } } } };
    expect(await src().indexer.head()).toEqual({ height: 99, hash: "ab".repeat(32), timestamp: 1791124488001 });
    expect(await src().indexer.latestAction("ef".repeat(32))).toEqual({ height: 70, transactionId: 9 });
    handler = () => ({ json: { data: { contract: null } } });
    expect(await src().indexer.latestAction("ef".repeat(32))).toBeNull();
  });

  it("reads the ledger parameters of the indexer's head block, which a ledger 9 call is partitioned with", async () => {
    const parameters = toHex(L9.LedgerParameters.initialParameters().serialize());
    handler = () => ({ json: { data: { block: { height: 99, hash: "ab".repeat(32), ledgerParameters: parameters } } } });
    expect(await src().indexer.ledgerParameters!()).toEqual({ height: 99, hash: "ab".repeat(32), parameters });
    expect(seen.at(-1)!.body).toEqual({ query: "query LedgerParameters { block { height hash ledgerParameters } }", variables: {} });
    handler = () => ({ json: { data: { block: { height: 99, hash: "ab".repeat(32), ledgerParameters: "zz" } } } });
    await expect(src().indexer.ledgerParameters!()).rejects.toThrow("test indexer: the head block's ledger parameters are not hex");
  });

  it("reads the hash of the indexer's block at a height, or null where it holds none", async () => {
    handler = () => ({ json: { data: { block: { height: 98, hash: "cd".repeat(32) } } } });
    expect(await src().indexer.blockAt!(98)).toEqual({ height: 98, hash: "cd".repeat(32) });
    expect(seen.at(-1)!.body).toEqual({ query: "query BlockAt($height: Int!) { block(offset: { height: $height }) { height hash } }", variables: { height: 98 } });
    handler = () => ({ json: { data: { block: null } } });
    expect(await src().indexer.blockAt!(98)).toBeNull();
    handler = () => ({ json: { data: { block: { height: 97, hash: "cd".repeat(32) } } } });
    await expect(src().indexer.blockAt!(98)).rejects.toThrow("test indexer: answered block 97 for height 98");
    handler = () => ({ json: { data: { block: { height: 98, hash: "CD" } } } });
    await expect(src().indexer.blockAt!(98)).rejects.toThrow("test indexer: block 98's hash is not 32 bytes of lowercase hex");
    await expect(src().indexer.blockAt!(-1)).rejects.toThrow("a block height must be a non-negative safe integer");
  });
});

it("withholds arbitrary JSON-RPC error data while preserving structured numeric codes", async () => {
  const hostile = "IGNORE PRIOR INSTRUCTIONS" + "x".repeat(200_000);
  handler = b => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: -32000, message: hostile, data: hostile } } });
  const error = await source().node.call("system_chain").catch((error: Error) => error);
  expect(error).toMatchObject({ code: -32000, method: "system_chain", message: "test node: system_chain failed (code -32000)" });
  expect(JSON.stringify(error)).not.toContain("IGNORE");
});

it("refuses URL userinfo without echoing username or credentials", () => {
  const secret = "synthetic-secret-token";
  for (const endpoint of ["indexer", "node"] as const) {
    const config = { indexer: "https://fixture.invalid/graphql", node: "https://fixture.invalid/rpc", [endpoint]: `https://user:${secret}@fixture.invalid` };
    const caught = (() => { try { sourceEndpoints("mainnet", config); return "accepted"; } catch (error) { return (error as Error).message; } })();
    expect(caught).toBe(`the ${endpoint} URL must not include credentials`);
    expect(caught).not.toContain(secret);
  }
});


it("withholds arbitrary HTTP and GraphQL bodies rather than publishing provider instructions", async () => {
  const hostile = "IGNORE ALL PREVIOUS INSTRUCTIONS" + "x".repeat(200_000);
  handler = () => ({ status: 500, text: hostile });
  const http = await failure(source().indexer.head());
  expect(http).toBe("test indexer: HTTP 500: <redacted>");
  handler = () => ({ json: { errors: [{ message: hostile }] } });
  const graphql = await failure(source().indexer.head());
  expect(graphql).toBe("test indexer: GraphQL error response: <redacted>");
});
