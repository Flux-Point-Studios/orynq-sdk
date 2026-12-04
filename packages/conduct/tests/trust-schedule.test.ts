import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it, vi } from "vitest";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductChainDigest, conductCheckpointBodyDigest, conductCheckpointDigest, conductCheckpointRoot, conductCheckpointSigners,
  snapshotConductTrustSchedule, verifyConductCheckpoint, verifyConductCheckpointChain, type ConductCheckpointLink, type ConductCheckpointTrust, type ConductCheckpointV1,
  type ConductTrustSchedule,
} from "../src/index.js";

const keyOf = (seed: number) => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
};
const K = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(keyOf);
const OPERATOR = keyOf(21).publicKey;
const rosterOf = (...indexes: number[]): ConductCheckpointTrust => ({ publicKeys: indexes.map(i => K[i]!.publicKey), threshold: 2 });
// P0 = {A, B, C}; P1 = {A, D, E} keeps A; R2 is disjoint from both.
const [P0, P1, R2] = [rosterOf(0, 1, 2), rosterOf(0, 3, 4), rosterOf(6, 7, 8)];
const M = "77".repeat(32);
const N = "88".repeat(32);
const genesisOf = (mandate: string): ConductCheckpointV1 => ({
  network: "preprod", contractAddress: "11".repeat(32), provider: "vm-test", guardRunId: "run-1", mandateCommitment: mandate, height: 0n,
  predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR, end: { ...CONDUCT_GENESIS_CURSOR, spent: 1n, nextGuardSequence: 1n },
  verifierKeysDigest: "55".repeat(32), measurementDigest: "66".repeat(32),
});
const next = (c: ConductCheckpointV1, spent = c.end.spent + 1n): ConductCheckpointV1 =>
  ({ ...c, height: c.height + 1n, predecessorRoot: conductCheckpointRoot(c), start: c.end, end: { ...c.end, spent, nextGuardSequence: c.end.nextGuardSequence + 1n } });
const chainOf = (mandate: string, length: number): ConductCheckpointV1[] => {
  const chain = [genesisOf(mandate)];
  while (chain.length < length) chain.push(next(chain.at(-1)!));
  return chain;
};
// A quorum of `roster` (its first two keys) over `c`.
const quorum = (c: ConductCheckpointV1, roster: ConductCheckpointTrust): ConductCheckpointLink["endorsements"] =>
  roster.publicKeys.slice(0, 2).map(publicKey => {
    const key = K.find(k => k.publicKey === publicKey)!;
    return { publicKey, signature: sign(null, conductCheckpointDigest(c, roster), key.privateKey).toString("hex") };
  });
const linked = (chain: ConductCheckpointV1[], rosters: ConductCheckpointTrust[]): ConductCheckpointLink[] =>
  chain.map((checkpoint, i) => ({ checkpoint, endorsements: quorum(checkpoint, rosters[i]!) }));
const serving = (...mandates: string[]) => Object.fromEntries(mandates.map(mandate => [mandate, OPERATOR]));
// M is served by P0; the rotation to P1 ends it and serves N.
// The tip a rotation pins for an ended mandate whose verified chain is `chain`.
const endedAt = (chain: readonly ConductCheckpointV1[]) => ({ height: chain.at(-1)!.height, chainDigest: conductChainDigest(chain) });
// M never started under P0.
const ROTATED: ConductTrustSchedule = [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: null } }, { network: "preprod", trust: P1, mandates: serving(N), ended: {} }];

describe("trust schedule: each epoch serves its own mandates, and a rotation ends the outgoing epoch's", () => {
  it("validates a schedule: at least one epoch, each policy and each mandate in exactly one epoch, operator keys well formed", () => {
    expect(snapshotConductTrustSchedule(ROTATED)).toEqual(ROTATED);
    expect(snapshotConductTrustSchedule([{ network: "preprod", trust: P0, mandates: {}, ended: {} }])).toHaveLength(1);
    const invalid: Record<string, unknown> = {
      empty: [],
      "F-B: a mandate in two epochs": [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: null } }, { network: "preprod", trust: P1, mandates: serving(N), ended: { [N]: null } }, { network: "preprod", trust: R2, mandates: serving(M), ended: {} }],
      "a mandate in the next epoch": [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: null } }, { network: "preprod", trust: P1, mandates: serving(M), ended: {} }],
      "a repeated policy": [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: null } }, { network: "preprod", trust: P1, mandates: {}, ended: {} }, { network: "preprod", trust: P0, mandates: serving(N), ended: {} }],
      "an ended epoch without its mandate's tip": [{ network: "preprod", trust: P0, mandates: serving(M, N), ended: { [M]: null } }, { network: "preprod", trust: P1, mandates: {}, ended: {} }],
      "a tip for a mandate the epoch does not serve": [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: null, [N]: null } }, { network: "preprod", trust: P1, mandates: {}, ended: {} }],
      "a tip in the current epoch": [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: null } }],
      "a missing ended map": [{ network: "preprod", trust: P0, mandates: serving(M) }],
      "a numeric tip height": [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: { height: 0, chainDigest: "ab".repeat(32) } } }, { network: "preprod", trust: P1, mandates: {}, ended: {} }],
      "an uppercase chain digest": [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: { height: 0n, chainDigest: "AB".repeat(32) } } }, { network: "preprod", trust: P1, mandates: {}, ended: {} }],
      "an extra tip field": [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: { height: 0n, chainDigest: "ab".repeat(32), root: "ab".repeat(32) } } }, { network: "preprod", trust: P1, mandates: {}, ended: {} }],
      "an anchored epoch": [{ network: "preprod", trust: P0, anchors: {}, closed: [] }],
      "an extra epoch field": [{ network: "preprod", trust: P0, mandates: {}, ended: {}, closed: [] }],
      "a malformed mandate": [{ network: "preprod", trust: P0, mandates: { [M.toUpperCase().replace(/7/g, "A")]: OPERATOR }, ended: {} }],
      "a malformed operator key": [{ network: "preprod", trust: P0, mandates: { [M]: OPERATOR.toUpperCase() }, ended: {} }],
      "an invalid policy": [{ network: "preprod", trust: { ...P0, threshold: 1 }, mandates: {}, ended: {} }],
      "an epoch without a network": [{ trust: P0, mandates: serving(M), ended: {} }],
      "an empty network": [{ network: "", trust: P0, mandates: serving(M), ended: {} }],
      "a network with a space": [{ network: "pre prod", trust: P0, mandates: serving(M), ended: {} }],
      "a network that is no string": [{ network: 1, trust: P0, mandates: serving(M), ended: {} }],
    };
    const c = genesisOf(M);
    for (const [label, schedule] of Object.entries(invalid)) {
      expect(() => snapshotConductTrustSchedule(schedule as ConductTrustSchedule), label).toThrow(TypeError);
      expect(verifyConductCheckpointChain(linked([c], [P0]), schedule as ConductTrustSchedule), label).toBe(false);
    }
  });

  it("F-A: a fork of an ended mandate under the new roster never verifies, while its history under its own epoch does", () => {
    const [c0, x] = chainOf(M, 2) as [ConductCheckpointV1, ConductCheckpointV1];
    const y = next(c0, 8n);
    const history = linked([c0, x], [P0, P0]);
    expect(verifyConductCheckpointChain(history, [{ network: "preprod", trust: P0, mandates: serving(M), ended: {} }])).toBe(true);
    const pinned: ConductTrustSchedule = [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: endedAt([c0, x]) } }, ROTATED[1]!];
    expect(verifyConductCheckpointChain(history, pinned)).toBe(true);
    for (const fork of [linked([c0, y], [P0, P1]), linked([c0, y], [P1, P1]), linked([c0, y], [P0, P0])]) expect(verifyConductCheckpointChain(fork, pinned)).toBe(false);
  });

  it("verifies a mandate's chain only under the one epoch serving it: a mixed-policy chain and a mandate no epoch serves are refused", () => {
    const chain = chainOf(N, 3);
    expect(verifyConductCheckpointChain(linked(chain, [P1, P1, P1]), ROTATED)).toBe(true);
    for (const rosters of [[P0, P1, P1], [P1, P0, P1], [P1, P1, R2], [P0, P0, P0]]) expect(verifyConductCheckpointChain(linked(chain, rosters), ROTATED)).toBe(false);
    expect(verifyConductCheckpointChain(linked(chainOf("99".repeat(32), 1), [P1]), ROTATED)).toBe(false);
    expect(verifyConductCheckpointChain([...linked(chain.slice(0, 1), [P1]), ...linked(chainOf(M, 2).slice(1), [P1])], ROTATED)).toBe(false);
  });

  it("verifies a chain only on the network its epoch pins, one network per chain, each epoch pinning its own", () => {
    const chain = chainOf(N, 3);
    const on = (network: string) => chain.map(c => ({ ...c, network }));
    const pinning = (network: string): ConductTrustSchedule => [ROTATED[0]!, { ...ROTATED[1]!, network }];
    expect(verifyConductCheckpointChain(linked(on("undeployed"), [P1, P1, P1]), pinning("undeployed"))).toBe(true);
    expect(verifyConductCheckpointChain(linked(on("undeployed"), [P1, P1, P1]), pinning("preprod"))).toBe(false);
    expect(verifyConductCheckpointChain(linked(on("mainnet"), [P1, P1, P1]), pinning("preprod"))).toBe(false);
    const [h0, h1, h2] = on("undeployed") as [ConductCheckpointV1, ConductCheckpointV1, ConductCheckpointV1];
    for (const [label, mixed] of Object.entries({
      "genesis on undeployed, then preprod": [h0, { ...h1, network: "preprod" }, { ...h2, network: "preprod" }],
      "preprod with one undeployed link": [{ ...h0, network: "preprod" }, h1, { ...h2, network: "preprod" }],
      "preprod, then mainnet": [{ ...h0, network: "preprod" }, { ...h1, network: "preprod" }, { ...h2, network: "mainnet" }],
    })) {
      expect(verifyConductCheckpointChain(linked(mixed, [P1, P1, P1]), pinning("preprod")), label).toBe(false);
      expect(verifyConductCheckpointChain(linked(mixed, [P1, P1, P1]), pinning("undeployed")), label).toBe(false);
    }
    expect(verifyConductCheckpoint(h0, pinning("undeployed"), quorum(h0, P1), null)).toBe(true);
    expect(verifyConductCheckpoint(h0, pinning("preprod"), quorum(h0, P1), null)).toBe(false);
    expect(verifyConductCheckpoint(h1, pinning("preprod"), quorum(h1, P1), h0)).toBe(false);
    const preprodHistory = chainOf(M, 2);
    const ended: ConductTrustSchedule = [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: endedAt(preprodHistory) } }, { ...ROTATED[1]!, network: "undeployed" }];
    expect(verifyConductCheckpointChain(linked(preprodHistory, [P0, P0]), ended)).toBe(true);
    expect(verifyConductCheckpointChain(linked(on("undeployed"), [P1, P1, P1]), ended)).toBe(true);
    expect(verifyConductCheckpointChain(linked(chain, [P1, P1, P1]), ended)).toBe(false);
  });

  it("a key kept across a rotation keeps its body claim, but its old-policy signature never counts under the new policy", () => {
    const [c0] = chainOf(N, 1) as [ConductCheckpointV1];
    expect(Buffer.from(conductCheckpointDigest(c0, P0)).equals(Buffer.from(conductCheckpointDigest(c0, P1)))).toBe(false);
    expect(conductCheckpointBodyDigest(c0)).toEqual(conductCheckpointBodyDigest({ ...c0 }));
    expect(conductCheckpointSigners(c0, P1, quorum(c0, P0)).size).toBe(0);
    expect(verifyConductCheckpointChain([{ checkpoint: c0, endorsements: [...quorum(c0, P0), ...quorum(c0, P1).slice(1)] }], ROTATED)).toBe(false);
  });

  it("P1: validates the schedule once per call, so verification is linear in links whatever the schedule's length", () => {
    const many: ConductTrustSchedule = Array.from({ length: 30 }, (_, e) => ({
      network: "preprod", trust: { publicKeys: Array.from({ length: 7 }, (_, i) => keyOf(10 + e + i).publicKey), threshold: 4 },
      mandates: e === 29 ? serving(N) : serving(((e + 16).toString(16)).repeat(32)),
      ended: e === 29 ? {} : { [((e + 16).toString(16)).repeat(32)]: null },
    }));
    const last = many.at(-1)!.trust;
    const signers = [39, 40, 41, 42].map(keyOf);
    const chain = chainOf(N, 50).map(checkpoint => ({ checkpoint, endorsements: signers.map(k => ({ publicKey: k.publicKey, signature: sign(null, conductCheckpointDigest(checkpoint, last), k.privateKey).toString("hex") })) }));
    const timed = (schedule: ConductTrustSchedule) => {
      const start = performance.now();
      expect(verifyConductCheckpointChain(chain, schedule)).toBe(true);
      return performance.now() - start;
    };
    const one = timed([{ network: "preprod", trust: last, mandates: serving(N), ended: {} }]);
    const thirty = timed(many);
    expect(thirty).toBeLessThan(3 * one + 500);
  });

  describe("F1: a rotation pins where each ended mandate stopped", () => {
    // M's honest chain, heights 0..2, endorsed under P0 before the rotation, which pins its tip; K1 and K2 (B, C) are retired.
    const [h0, h1, h2] = chainOf(M, 3) as [ConductCheckpointV1, ConductCheckpointV1, ConductCheckpointV1];
    const honest = linked([h0, h1, h2], [P0, P0, P0]);
    const schedule: ConductTrustSchedule = [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: endedAt([h0, h1, h2]) } }, { network: "preprod", trust: P1, mandates: serving(N), ended: {} }];
    const retired = (c: ConductCheckpointV1, signers: number[]): ConductCheckpointLink =>
      ({ checkpoint: c, endorsements: signers.map(i => ({ publicKey: K[i]!.publicKey, signature: sign(null, conductCheckpointDigest(c, P0), K[i]!.privateKey).toString("hex") })) });

    it("verifies the honest history of an ended mandate exactly to its pinned tip, and no prefix of it", () => {
      expect(verifyConductCheckpointChain(honest, schedule)).toBe(true);
      expect(verifyConductCheckpointChain(honest.slice(0, 2), schedule)).toBe(false);
      expect(verifyConductCheckpointChain(honest.slice(0, 1), schedule)).toBe(false);
    });

    it("verifies a single link only for a mandate of the current epoch: every link of an ended mandate, past its tip, forked at it or its own, is refused", () => {
      const h3 = next(h2);
      expect(verifyConductCheckpoint(h3, schedule, retired(h3, [1, 2]).endorsements, h2)).toBe(false);
      expect(verifyConductCheckpoint(h3, schedule, quorum(h3, P1), h2)).toBe(false);
      expect(verifyConductCheckpoint(h2, schedule, quorum(h2, P1), h1)).toBe(false);
      const fork = next(h1, 999n);
      expect(verifyConductCheckpoint(fork, schedule, retired(fork, [1, 2]).endorsements, h1)).toBe(false);
      expect(verifyConductCheckpoint(h2, schedule, honest[2]!.endorsements, h1)).toBe(false);
      expect(verifyConductCheckpoint(h0, schedule, honest[0]!.endorsements, null)).toBe(false);
      const [n0, n1] = chainOf(N, 2) as [ConductCheckpointV1, ConductCheckpointV1];
      expect(verifyConductCheckpoint(n0, schedule, quorum(n0, P1), null)).toBe(true);
      expect(verifyConductCheckpoint(n1, schedule, quorum(n1, P1), n0)).toBe(true);
      expect(verifyConductCheckpoint(n1, schedule, quorum(n1, P0), n0)).toBe(false);
      const [stray] = chainOf("99".repeat(32), 1) as [ConductCheckpointV1];
      expect(verifyConductCheckpoint(stray, schedule, quorum(stray, P1), null)).toBe(false);
    });

    it("refuses a retired roster's extension past the tip, by K1+K2 and by K0+K2", () => {
      const h3 = next(h2, 10_000n);
      expect(verifyConductCheckpointChain([...honest, retired(h3, [1, 2]), retired(next(h3, 20_000n), [1, 2])], schedule)).toBe(false);
      expect(verifyConductCheckpointChain([...honest, retired(next(h2), [0, 2])], schedule)).toBe(false);
    });

    it("refuses a fork below the tip with its spend reset, and an alternative genesis", () => {
      const f1 = next(h0, 1n);
      expect(verifyConductCheckpointChain([honest[0]!, retired(f1, [1, 2]), retired(next(f1, 1n), [1, 2])], schedule)).toBe(false);
      const g0 = { ...genesisOf(M), guardRunId: "run-evil", end: { ...CONDUCT_GENESIS_CURSOR, spent: 0n, nextGuardSequence: 5n } };
      const g1 = next(g0, 0n);
      expect(verifyConductCheckpointChain([retired(g0, [1, 2]), retired(g1, [1, 2]), retired(next(g1, 0n), [1, 2])], schedule)).toBe(false);
    });

    it("refuses an earlier link relabelled under the same root: the pin covers every body, not only the tip's", () => {
      const relabelled = { ...h1, guardRunId: "relabelled" };
      expect(conductCheckpointRoot(relabelled)).toBe(conductCheckpointRoot(h1));
      expect(conductCheckpointBodyDigest(relabelled)).not.toEqual(conductCheckpointBodyDigest(h1));
      expect(verifyConductCheckpointChain([honest[0]!, retired(relabelled, [1, 2]), honest[2]!], schedule)).toBe(false);
    });

    it("verifies no chain of a mandate that ended without starting", () => {
      const never: ConductTrustSchedule = [{ network: "preprod", trust: P0, mandates: serving(M), ended: { [M]: null } }, schedule[1]!];
      expect(verifyConductCheckpointChain(honest, never)).toBe(false);
      expect(verifyConductCheckpointChain(honest.slice(0, 1), never)).toBe(false);
    });

    it("chains the bodies in order under its own domain: any change to the chain changes the digest", () => {
      const digest = conductChainDigest([h0, h1, h2]);
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      for (const other of [[h0, h1], [h0, h2, h1], [h0, h1, { ...h2, provider: "other" }], [h1, h2]]) expect(conductChainDigest(other)).not.toBe(digest);
      expect(() => conductChainDigest([])).toThrow(TypeError);
    });
  });

  it("F2: validates no operator key while validating a schedule, so a call's key checks do not grow with the schedule's mandates", () => {
    const calls = vi.spyOn(ed25519.Point, "fromHex");
    const scheduleWith = (count: number): ConductTrustSchedule => [{
      network: "preprod", trust: P1, mandates: Object.fromEntries([N, ...Array.from({ length: count }, (_, i) => createHash("sha256").update(`m${i}`).digest("hex"))].map(m => [m, OPERATOR])), ended: {},
    }];
    const chain = linked(chainOf(N, 3), [P1, P1, P1]);
    const counted = (schedule: ConductTrustSchedule) => {
      calls.mockClear();
      expect(verifyConductCheckpointChain(chain, schedule)).toBe(true);
      snapshotConductTrustSchedule(schedule);
      return calls.mock.calls.length;
    };
    try {
      expect(counted(scheduleWith(3000))).toBe(counted(scheduleWith(10)));
    } finally {
      calls.mockRestore();
    }
  });
});
