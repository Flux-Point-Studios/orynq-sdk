import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  authorizeConductCheckpoint, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointBodyDigest, conductCheckpointDigest,
  conductCheckpointFollows, conductCheckpointRoot, conductCheckpointSigners, conductCursorsEqual, conductOperatorSigned, conductTrustAt,
  conductTrustDigest, conductVerifierKeysDigest, decodeMandate, hexToBytes, mandateAtomsCommitment, mandateCommitment, verifyConductCheckpoint,
  verifyConductCheckpointChain, type ConductCheckpointTrust, type ConductCheckpointV1, type ConductTrustSchedule, type MandateV1,
} from "../src/index.js";

const keyOf = (seed: number) => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
};
const keys = [1, 2, 3, 4].map(keyOf);
const trust: ConductCheckpointTrust = { publicKeys: keys.slice(0, 3).map(k => k.publicKey), threshold: 2 };
const schedule: ConductTrustSchedule = [{ fromHeight: 0n, trust }];
const checkpoint: ConductCheckpointV1 = {
  network: "preprod", contractAddress: "11".repeat(32), provider: "vm-test", guardRunId: "run-1",
  mandateCommitment: "22".repeat(32), height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR,
  end: { traceRoot: "44".repeat(32), nextGuardSequence: 1n, nextTraceSequence: 4n, windowIndex: 0n, spent: 5n, lastTimestamp: 2n, lastGuardClock: 2n },
  verifierKeysDigest: "55".repeat(32), measurementDigest: "66".repeat(32),
};
const next = (c: ConductCheckpointV1, height: bigint): ConductCheckpointV1 =>
  ({ ...c, height, predecessorRoot: conductCheckpointRoot(c), start: c.end, end: { ...c.end, nextGuardSequence: c.end.nextGuardSequence + 1n } });
const signBy = (index: number, c: ConductCheckpointV1, policy = trust) =>
  ({ publicKey: keys[index]!.publicKey, signature: sign(null, conductCheckpointDigest(c, policy), keys[index]!.privateKey).toString("hex") });
const vectors = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/mandate-vectors.json"), "utf8")) as { valid: { cborHex: string }[] };
const MANDATE = decodeMandate(hexToBytes(vectors.valid[0]!.cborHex));

// A copy of `target` whose `name` answers `values` in turn, one per read, then the last for every later read.
function twoFaced<T extends object>(target: T, name: string, values: readonly unknown[]): T {
  let reads = 0;
  const copy = { ...target };
  Object.defineProperty(copy, name, { enumerable: true, configurable: true, get: () => values[Math.min(reads++, values.length - 1)] });
  return copy as T;
}

// A deep plain copy of `value` inside counting proxies: every property read is tallied by its path.
function counted<T>(value: T, counts: Map<string, number>, path = "$"): T {
  if (typeof value !== "object" || value === null || value instanceof Uint8Array) return value;
  const plain = Array.isArray(value) ? [...value] : { ...value };
  return new Proxy(plain as object, {
    get(target, key, receiver) {
      const name = `${path}.${String(key)}`;
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return counted(Reflect.get(target, key, receiver), counts, name);
    },
  }) as T;
}
// The paths `run` read more than once when every argument is wrapped in counting proxies.
async function rereads(run: (wrap: <T>(value: T) => T) => unknown): Promise<string[]> {
  const counts = new Map<string, number>();
  let argument = 0;
  await run(value => counted(value, counts, `$${argument++}`));
  return [...counts].filter(([, n]) => n > 1).map(([name, n]) => `${name} x${n}`);
}

describe("conduct inputs are snapshotted once at every public entry", () => {
  it("refuses a checkpoint with a malformed, missing or extra field at the entry, before any digest", () => {
    const malformed: Record<string, unknown> = {
      "an uppercase end root": { ...checkpoint, end: { ...checkpoint.end, traceRoot: "AB".repeat(32) } },
      "a numeric height": { ...checkpoint, height: 0 },
      "a missing field": (({ provider: _provider, ...rest }) => rest)(checkpoint),
      "an extra field": { ...checkpoint, note: "x" },
      "an extra cursor field": { ...checkpoint, end: { ...checkpoint.end, note: 1n } },
    };
    for (const [label, bad] of Object.entries(malformed)) {
      expect(() => conductCheckpointRoot(bad as ConductCheckpointV1), label).toThrow();
      expect(() => conductCheckpointBodyDigest(bad as ConductCheckpointV1), label).toThrow();
    }
  });

  it("G2: a threshold that answers 2 to one read and 0 to the rest counts a quorum of 2", () => {
    const shifty = twoFaced(trust, "threshold", [2, 0]);
    expect(verifyConductCheckpoint(checkpoint, shifty, [], null)).toBe(false);
    expect(conductCheckpointSigners(checkpoint, twoFaced(trust, "threshold", [2, 0]), [signBy(0, checkpoint)]).size).toBe(1);
    expect(verifyConductCheckpoint(checkpoint, twoFaced(trust, "threshold", [2, 0]), [signBy(0, checkpoint)], null)).toBe(false);
  });

  it("G3: a spend cap that answers 9 to one read and 1000 to the rest commits one mandate in both C and K", () => {
    const raised = { ...MANDATE.spendCap, amount: 1000n };
    const shifty: MandateV1 = twoFaced(MANDATE, "spendCap", [MANDATE.spendCap, raised]);
    expect(Buffer.from(mandateAtomsCommitment(shifty)).equals(Buffer.from(mandateAtomsCommitment(MANDATE)))).toBe(true);
    expect(Buffer.from(mandateAtomsCommitment(twoFaced(MANDATE, "spendCap", [raised, MANDATE.spendCap])))
      .equals(Buffer.from(mandateAtomsCommitment({ ...MANDATE, spendCap: raised })))).toBe(true);
  });

  it("reads every property of every argument at most once, at each public entry", async () => {
    const second = next(checkpoint, 1n);
    const endorsements = [signBy(0, second), signBy(1, second)];
    const operatorKey = keyOf(21);
    const claimed = new Map<string, string>();
    const operator = {
      publicKey: operatorKey.publicKey,
      claim: (position: string, digest: string) => { if (!claimed.has(position)) claimed.set(position, digest); return claimed.get(position)!; },
      sign: (digest: Uint8Array) => new Uint8Array(sign(null, digest, operatorKey.privateKey)),
    };
    const signature = await authorizeConductCheckpoint(operator, checkpoint);
    const entries: Record<string, (wrap: <T>(value: T) => T) => unknown> = {
      conductCheckpointRoot: w => conductCheckpointRoot(w(second)),
      "conductCheckpointRoot at height 0": w => conductCheckpointRoot(w(checkpoint)),
      conductCheckpointDigest: w => conductCheckpointDigest(w(second), w(trust)),
      conductCheckpointBodyDigest: w => conductCheckpointBodyDigest(w(second)),
      conductTrustDigest: w => conductTrustDigest(w(trust)),
      conductTrustAt: w => conductTrustAt(w(schedule), 0n),
      conductVerifierKeysDigest: w => conductVerifierKeysDigest(w({ st_pa: Uint8Array.of(1), st_pd4: Uint8Array.of(2) })),
      conductCheckpointFollows: w => conductCheckpointFollows(w(second), w(checkpoint)),
      conductCheckpointSigners: w => conductCheckpointSigners(w(second), w(trust), w(endorsements)),
      conductCursorsEqual: w => conductCursorsEqual(w(second.start), w(checkpoint.end)),
      conductOperatorSigned: w => conductOperatorSigned(w(checkpoint), operatorKey.publicKey, signature),
      verifyConductCheckpoint: w => verifyConductCheckpoint(w(second), w(trust), w(endorsements), w(checkpoint)),
      verifyConductCheckpointChain: w => verifyConductCheckpointChain(w([{ checkpoint, endorsements: [signBy(0, checkpoint), signBy(1, checkpoint)] }, { checkpoint: second, endorsements }]), w(schedule)),
      authorizeConductCheckpoint: w => authorizeConductCheckpoint(w(operator), w(checkpoint)),
      mandateAtomsCommitment: w => mandateAtomsCommitment(w(MANDATE)),
      mandateCommitment: w => mandateCommitment(w(MANDATE)),
    };
    for (const [name, run] of Object.entries(entries)) expect(await rereads(run), name).toEqual([]);
  });
});

describe("conduct trust schedule", () => {
  const rotated: ConductCheckpointTrust = { publicKeys: [keys[0]!.publicKey, keys[1]!.publicKey, keys[3]!.publicKey], threshold: 2 };
  const rotation: ConductTrustSchedule = [{ fromHeight: 0n, trust }, { fromHeight: 2n, trust: rotated }];

  it("picks the epoch covering a height, and refuses a schedule that does not start at 0 or does not increase", () => {
    expect(conductTrustAt(rotation, 0n)).toEqual(trust);
    expect(conductTrustAt(rotation, 1n)).toEqual(trust);
    expect(conductTrustAt(rotation, 2n)).toEqual(rotated);
    expect(conductTrustAt(rotation, 99n)).toEqual(rotated);
    for (const bad of [[], [{ fromHeight: 1n, trust }], [{ fromHeight: 0n, trust }, { fromHeight: 0n, trust: rotated }],
      [{ fromHeight: 0n, trust }, { fromHeight: 3n, trust: rotated }, { fromHeight: 2n, trust }], [{ fromHeight: 0n, trust: { ...trust, threshold: 1 } }],
      [{ fromHeight: 0, trust }]]) {
      expect(() => conductTrustAt(bad as never, 0n), JSON.stringify(bad, (_, v) => (typeof v === "bigint" ? `${v}n` : v))).toThrow();
      expect(verifyConductCheckpointChain([{ checkpoint, endorsements: [signBy(0, checkpoint), signBy(1, checkpoint)] }], bad as never)).toBe(false);
    }
  });

  it("verifies each link under the epoch covering its height: a rotation passes across the handoff, a retired roster does not outlive its epoch", () => {
    const c1 = next(checkpoint, 1n);
    const c2 = next(c1, 2n);
    const links = [
      { checkpoint, endorsements: [signBy(0, checkpoint), signBy(2, checkpoint)] },
      { checkpoint: c1, endorsements: [signBy(1, c1), signBy(2, c1)] },
      { checkpoint: c2, endorsements: [signBy(0, c2, rotated), signBy(3, c2, rotated)] },
    ];
    expect(verifyConductCheckpointChain(links, rotation)).toBe(true);
    // The retired roster's signatures at height 2 (including retired key 3) are no quorum there.
    const retired = { checkpoint: c2, endorsements: [signBy(1, c2), signBy(2, c2)] };
    expect(verifyConductCheckpointChain([links[0]!, links[1]!, retired], rotation)).toBe(false);
    expect(verifyConductCheckpointChain(links, schedule)).toBe(false);
  });
});
