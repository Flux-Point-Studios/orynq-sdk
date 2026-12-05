import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, CONDUCT_REPLAY_V2, conductCheckpointBodyDigest, conductCheckpointDigest, conductCheckpointFollows,
  conductCheckpointRoot, conductCursorsEqual, snapshotConductCheckpoint, verifyConductCheckpoint, verifyConductCheckpointChain,
  type ConductCheckpoint, type ConductCheckpointTrust, type ConductCheckpointV1, type ConductCheckpointV2, type ConductTrustSchedule,
} from "../src/index.js";

// The known answers come from fixtures/checkpoint-v2-vectors.py: Python hashlib and json alone, not the code under test.
interface JsonCursor { traceRoot: string; nextGuardSequence: string; nextTraceSequence: string; state: string }
interface Case {
  readonly name: string; readonly root: string; readonly bodyDigest: string; readonly digest: string;
  readonly checkpoint: Record<string, string> & { start: JsonCursor; end: JsonCursor };
}
const VECTORS: { trust: ConductCheckpointTrust; cases: Case[] } = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/checkpoint-v2-vectors.json"), "utf8"));
const cursorOf = (c: JsonCursor) => ({ traceRoot: c.traceRoot, nextGuardSequence: BigInt(c.nextGuardSequence), nextTraceSequence: BigInt(c.nextTraceSequence), state: c.state });
const checkpointOf = ({ checkpoint: c }: Case): ConductCheckpointV2 => ({
  generation: CONDUCT_REPLAY_V2, network: c.network!, contractAddress: c.contractAddress!, provider: c.provider!, guardRunId: c.guardRunId!,
  mandateCommitment: c.mandateCommitment!, height: BigInt(c.height!), predecessorRoot: c.predecessorRoot!, start: cursorOf(c.start), end: cursorOf(c.end),
  verifierKeysDigest: c.verifierKeysDigest!, measurementDigest: c.measurementDigest!,
});
const [genesis, second] = VECTORS.cases.map(checkpointOf) as [ConductCheckpointV2, ConductCheckpointV2];
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

const seedKey = (seed: number) => createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
const KEYS = [seedKey(1), seedKey(2)];
const trust = VECTORS.trust;
const schedule: ConductTrustSchedule = [{ network: "preprod", trust, mandates: { [genesis.mandateCommitment]: trust.publicKeys[0]! }, ended: {} }];
const quorum = (c: ConductCheckpoint) => KEYS.map((key, i) => ({ publicKey: trust.publicKeys[i]!, signature: sign(null, conductCheckpointDigest(c, trust), key).toString("hex") }));

// The v1 checkpoint at the same position, with the v1 cursor of the same counters.
const v1Of = (c: ConductCheckpointV2): ConductCheckpointV1 => {
  const { generation: _generation, start, end, ...rest } = c;
  const cursor = ({ state: _state, ...counters }: ConductCheckpointV2["start"]) => ({ ...counters, windowIndex: 0n, spent: 0n, lastTimestamp: 0n, lastGuardClock: 0n });
  return { ...rest, start: cursor(start), end: cursor(end) };
};

describe("checkpoint v2 matches the Python known answers", () => {
  it("names its generation", () => {
    expect(CONDUCT_REPLAY_V2).toBe("orynq:conduct-replay:v2");
  });

  it.each(VECTORS.cases)("$name: root, body digest and endorsement digest", c => {
    const checkpoint = checkpointOf(c);
    expect(conductCheckpointRoot(checkpoint)).toBe(c.root);
    expect(hex(conductCheckpointBodyDigest(checkpoint))).toBe(c.bodyDigest);
    expect(hex(conductCheckpointDigest(checkpoint, trust))).toBe(c.digest);
  });

  it("the v1 checkpoint fixture's root and digest are unchanged", () => {
    const v1: ConductCheckpointV1 = {
      network: "preprod", contractAddress: "11".repeat(32), provider: "vm-test", guardRunId: "run-1",
      mandateCommitment: "22".repeat(32), height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR,
      end: { traceRoot: "44".repeat(32), nextGuardSequence: 1n, nextTraceSequence: 4n, windowIndex: 0n, spent: 5n, lastTimestamp: 2n, lastGuardClock: 2n },
      verifierKeysDigest: "55".repeat(32), measurementDigest: "66".repeat(32),
    };
    expect(conductCheckpointRoot(v1)).toBe("2179c8e1e94c1f997483c76fdb8d354d5a561cbd83dde0d0dc559cd21c3bf30b");
  });
});

describe("a v2 checkpoint is its own generation", () => {
  it("digests apart from a v1 checkpoint at the same position", () => {
    expect(hex(conductCheckpointBodyDigest(genesis))).not.toBe(hex(conductCheckpointBodyDigest(v1Of(genesis))));
    expect(conductCheckpointRoot(genesis)).not.toBe(conductCheckpointRoot(v1Of(genesis)));
  });

  it("follows only a v2 predecessor, and a v1 checkpoint only a v1 one", () => {
    expect(conductCheckpointFollows(second, genesis)).toBe(true);
    expect(conductCheckpointFollows({ ...second, predecessorRoot: conductCheckpointRoot(v1Of(genesis)) }, v1Of(genesis) as unknown as ConductCheckpointV2)).toBe(false);
    expect(conductCheckpointFollows({ ...v1Of(second), predecessorRoot: conductCheckpointRoot(genesis), start: v1Of(genesis).end }, genesis)).toBe(false);
  });

  it.each([
    ["another generation", { ...genesis, generation: "orynq:conduct-replay:v3" }],
    ["a v1 cursor under the v2 generation", { ...genesis, start: CONDUCT_GENESIS_CURSOR }],
    ["a v2 cursor without the generation", (({ generation: _g, ...rest }) => rest)(genesis)],
    ["a state of 31 bytes", { ...genesis, end: { ...genesis.end, state: "77".repeat(31) } }],
  ])("refuses %s", (_label, bad) => {
    expect(() => snapshotConductCheckpoint(bad as unknown as ConductCheckpoint)).toThrow(TypeError);
  });

  it("starts a mandate's chain at the genesis trace root and sequences, with a salted state the contract opens", () => {
    expect(() => conductCheckpointRoot(genesis)).not.toThrow();
    expect(() => conductCheckpointRoot({ ...genesis, start: { ...genesis.start, nextGuardSequence: 1n } })).toThrow(TypeError);
    expect(() => conductCheckpointRoot({ ...genesis, start: { ...genesis.start, traceRoot: "44".repeat(32) } })).toThrow(TypeError);
    expect(() => conductCheckpointRoot({ ...genesis, start: { ...genesis.start, state: "00".repeat(32) } })).not.toThrow();
  });

  it("compares v2 cursors field by field, state included", () => {
    expect(conductCursorsEqual(genesis.end, { ...genesis.end })).toBe(true);
    expect(conductCursorsEqual(genesis.end, { ...genesis.end, state: "78".repeat(32) })).toBe(false);
  });
});

describe("a v2 chain continues the guard log and the state exactly, and may open a new trace", () => {
  const restarted = { ...genesis.end, traceRoot: CONDUCT_GENESIS_CURSOR.traceRoot, nextTraceSequence: 0n };
  const after = (start: ConductCheckpointV2["start"]): ConductCheckpointV2 => ({ ...second, start });

  it("accepts a start at the predecessor's end, or at a new trace's genesis with the log and the state carried over", () => {
    expect(conductCheckpointFollows(after(genesis.end), genesis)).toBe(true);
    expect(conductCheckpointFollows(after(restarted), genesis)).toBe(true);
  });

  it.each([
    ["another guard sequence", { ...restarted, nextGuardSequence: 2n }],
    ["another state", { ...restarted, state: "78".repeat(32) }],
    ["a new trace that keeps the old trace sequence floor", { ...restarted, nextTraceSequence: genesis.end.nextTraceSequence }],
    ["another trace root that is not the genesis root", { ...genesis.end, traceRoot: "45".repeat(32) }],
    ["the predecessor's trace with its sequence floor reset", { ...genesis.end, nextTraceSequence: 0n }],
  ])("refuses a start with %s", (_label, start) => {
    expect(conductCheckpointFollows(after(start), genesis)).toBe(false);
  });

  it("verifies a quorum-signed v2 chain, and refuses one whose link is signed over the v1 digest", () => {
    const links = [genesis, second].map(checkpoint => ({ checkpoint, endorsements: quorum(checkpoint) }));
    expect(verifyConductCheckpoint(genesis, schedule, quorum(genesis), null)).toBe(true);
    expect(verifyConductCheckpointChain(links, schedule)).toBe(true);
    const v1Signed = { checkpoint: second, endorsements: quorum(v1Of(second)) };
    expect(verifyConductCheckpointChain([links[0]!, v1Signed], schedule)).toBe(false);
  });
});
