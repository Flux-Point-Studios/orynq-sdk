import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkEndpoints } from "../src/endpoints.js";

const dir = mkdtempSync(join(tmpdir(), "orynq-endpoints-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const projectIdFile = join(dir, "project_id");
writeFileSync(projectIdFile, "preprodProjectId0123456789abcdefABCDEFG\n", { mode: 0o600 });
const oneamSessionFile = join(dir, "session.json");
writeFileSync(oneamSessionFile, JSON.stringify({ format: "orynq-oneam-read-session/v1", token: "0f4c2a9e-5b1d-4c3e-9a7f-2d6b8e1c0a53" }), { mode: 0o600 });

describe("networkEndpoints", () => {
  it("reads mainnet through Blockfrost only, with the project id from its owner-only file", () => {
    expect(networkEndpoints("mainnet", { blockfrostProjectIdFile: projectIdFile })).toEqual({
      operator: "blockfrost",
      indexer: "https://midnight-mainnet.blockfrost.io/api/v0",
      indexerWs: "wss://midnight-mainnet.blockfrost.io/api/v0/ws",
      node: "https://rpc.midnight-mainnet.blockfrost.io",
      headers: { project_id: "preprodProjectId0123456789abcdefABCDEFG" },
    });
    expect(() => networkEndpoints("mainnet")).toThrow(/mainnet needs a Blockfrost project id file or a 1AM session file: Midnight's hosted mainnet endpoints were retired on 2026-09-30/);
  });

  it("reads preprod through Blockfrost only too, since Midnight's hosted preprod node refuses a request the size of any deploy or anchor", () => {
    expect(networkEndpoints("preprod", { blockfrostProjectIdFile: projectIdFile })).toEqual({
      operator: "blockfrost",
      indexer: "https://midnight-preprod.blockfrost.io/api/v0",
      indexerWs: "wss://midnight-preprod.blockfrost.io/api/v0/ws",
      node: "https://rpc.midnight-preprod.blockfrost.io",
      headers: { project_id: "preprodProjectId0123456789abcdefABCDEFG" },
    });
    expect(() => networkEndpoints("preprod")).toThrow(
      "preprod needs a Blockfrost project id file or a 1AM session file: Midnight's hosted preprod node refuses JSON-RPC request bodies over about 7 KB, smaller than any deploy or anchor",
    );
  });

  it("reads either network through 1AM with a session from its owner-only file, and never through two providers at once", () => {
    expect(networkEndpoints("preprod", { oneamSessionFile })).toEqual({
      operator: "1am",
      indexer: "https://api-preprod.1am.xyz/api/v4/graphql",
      indexerWs: "wss://api-preprod.1am.xyz/api/v4/graphql/ws",
      node: "https://api-preprod.1am.xyz/rpc/midnight",
      headers: { "X-Session-Token": "0f4c2a9e-5b1d-4c3e-9a7f-2d6b8e1c0a53" },
    });
    expect(networkEndpoints("mainnet", { oneamSessionFile }).node).toBe("https://api.1am.xyz/rpc/midnight");
    expect(() => networkEndpoints("preprod", { blockfrostProjectIdFile: projectIdFile, oneamSessionFile })).toThrow("give a Blockfrost project id file or a 1AM session file, not both");
  });
});
