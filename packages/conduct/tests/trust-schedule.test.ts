import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointBodyDigest, conductCheckpointDigest, conductCheckpointRoot, conductCheckpointSigners, requireConductContinuation, snapshotConductTrustSchedule,
  verifyConductCheckpointChain, type ConductCheckpointLink, type ConductCheckpointTrust, type ConductCheckpointV1, type ConductTrustSchedule,
} from "../src/index.js";

const keyOf = (seed: number) => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
};
const K = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(keyOf);
const rosterOf = (from: number): ConductCheckpointTrust => ({ publicKeys: K.slice(from, from + 3).map(k => k.publicKey), threshold: 2 });
// Three disjoint rosters: R0 retired at the first rotation, R1 at the second.
const [R0, R1, R2] = [rosterOf(0), rosterOf(3), rosterOf(6)];
const M = "77".repeat(32);
const OTHER = "88".repeat(32);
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
const anchorAt = (c: ConductCheckpointV1) => ({ [c.mandateCommitment]: { height: c.height, root: conductCheckpointRoot(c) } });

describe("trust schedule: ordered epochs anchoring each continuing mandate's tip", () => {
  it("validates a schedule: non-empty, epoch 0 anchors nothing, no roster policy repeats, every anchor well formed", () => {
    const c = genesisOf(M);
    const valid: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(c), closed: [] }];
    expect(snapshotConductTrustSchedule(valid)).toEqual(valid);
    const root = conductCheckpointRoot(c);
    const invalid: Record<string, unknown> = {
      empty: [],
      "epoch 0 anchors": [{ trust: R0, anchors: anchorAt(c), closed: [] }],
      "a repeated policy": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: {}, closed: [] }, { trust: R0, anchors: {}, closed: [] }],
      "a height-epoch entry": [{ fromHeight: 0n, trust: R0 }],
      "an extra epoch field": [{ trust: R0, anchors: {}, closed: [], fromHeight: 0n }],
      "an uppercase anchor root": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: { [M]: { height: 0n, root: root.toUpperCase() } }, closed: [] }],
      "a numeric anchor height": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: { [M]: { height: 0, root } }, closed: [] }],
      "a malformed anchored mandate": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: { constructor: { height: 0n, root } }, closed: [] }],
      "an extra anchor field": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: { [M]: { height: 0n, root, note: 1 } }, closed: [] }],
      "an invalid policy": [{ trust: { ...R0, threshold: 1 }, anchors: {}, closed: [] }],
    };
    for (const [label, schedule] of Object.entries(invalid)) {
      expect(() => snapshotConductTrustSchedule(schedule as ConductTrustSchedule), label).toThrow(TypeError);
      expect(verifyConductCheckpointChain(linked([c], [R0]), schedule as ConductTrustSchedule), label).toBe(false);
    }
  });

  it("E1: retired keys' forged spend-reset predecessor is no quorum, at the endorser and in the chain, whether the rotation anchors the mandate or closes it", () => {
    const [c0] = chainOf(M, 1);
    const forged = next(c0!, 0n);
    const c2 = next(forged);
    for (const anchors of [anchorAt(c0!), {}]) {
      const schedule: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors, closed: [] }];
      expect(() => requireConductContinuation(c2, { checkpoint: forged, endorsements: quorum(forged, R0) }, schedule)).toThrow(/predecessor carries no quorum under the current trust epoch/);
      expect(verifyConductCheckpointChain(linked([c0!, forged, c2], [R0, R0, R1]), schedule)).toBe(false);
      expect(verifyConductCheckpointChain(linked([c0!, forged], [R0, R0]), schedule)).toBe(false);
    }
  });

  it("E2: a mandate new since the rotation is live under the new roster alone", () => {
    const schedule: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(genesisOf(M)), closed: [] }];
    const chain = chainOf(OTHER, 3);
    expect(requireConductContinuation(chain[0]!, null, schedule)).toEqual(R1);
    expect(requireConductContinuation(chain[1]!, { checkpoint: chain[0]!, endorsements: quorum(chain[0]!, R1) }, schedule)).toEqual(R1);
    expect(verifyConductCheckpointChain(linked(chain, [R1, R1, R1]), schedule)).toBe(true);
    // The retired roster cannot start one.
    expect(verifyConductCheckpointChain(linked(chain, [R0, R0, R0]), schedule)).toBe(false);
  });

  it("continues an anchored mandate under the new roster, from exactly the anchored tip", () => {
    const chain = chainOf(M, 4);
    const schedule: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(chain[1]!), closed: [] }];
    // The anchored tip is accepted by its root alone; later predecessors by a current quorum.
    expect(requireConductContinuation(chain[2]!, { checkpoint: chain[1]!, endorsements: [] }, schedule)).toEqual(R1);
    expect(requireConductContinuation(chain[3]!, { checkpoint: chain[2]!, endorsements: quorum(chain[2]!, R1) }, schedule)).toEqual(R1);
    expect(verifyConductCheckpointChain(linked(chain, [R0, R0, R1, R1]), schedule)).toBe(true);
    expect(verifyConductCheckpointChain(linked(chain.slice(0, 2), [R0, R0]), schedule)).toBe(true);
    // Short of the anchor the chain has not reached the current epoch.
    expect(verifyConductCheckpointChain(linked(chain.slice(0, 1), [R0]), schedule)).toBe(false);
    // At or below the anchored height the current epoch endorses nothing for this mandate, genesis included.
    expect(() => requireConductContinuation(chain[1]!, { checkpoint: chain[0]!, endorsements: quorum(chain[0]!, R1) }, schedule))
      .toThrow(/anchors this mandate at or above the checkpoint's height/);
    expect(() => requireConductContinuation(chain[0]!, null, schedule)).toThrow(/anchored at a trust rotation/);
  });

  it("refuses an unanchored pre-rotation mandate: it was closed at the rotation", () => {
    const chain = chainOf(M, 3);
    const schedule: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(genesisOf(OTHER)), closed: [] }];
    expect(verifyConductCheckpointChain(linked(chain.slice(0, 2), [R0, R0]), schedule)).toBe(false);
    expect(verifyConductCheckpointChain(linked(chain, [R0, R0, R1]), schedule)).toBe(false);
    expect(() => requireConductContinuation(chain[2]!, { checkpoint: chain[1]!, endorsements: quorum(chain[1]!, R0) }, schedule)).toThrow(/predecessor carries no quorum/);
    // The start epoch is the earliest that does not anchor the mandate and whose roster gives its genesis a quorum: a genesis
    // the retired roster also signed starts under it, and is closed.
    const both = { checkpoint: chain[0]!, endorsements: [...quorum(chain[0]!, R0), ...quorum(chain[0]!, R1)] };
    expect(verifyConductCheckpointChain([both], schedule)).toBe(false);
    expect(verifyConductCheckpointChain([{ checkpoint: chain[0]!, endorsements: quorum(chain[0]!, R1) }], schedule)).toBe(true);
  });

  it("never starts a chain under an epoch that anchors its mandate: the new roster's fork genesis for an anchored mandate is refused", () => {
    const chain = chainOf(M, 3);
    const fork = chainOf(M, 2).map(c => ({ ...c, guardRunId: "fork" }));
    fork[1] = { ...fork[1]!, predecessorRoot: conductCheckpointRoot(fork[0]!) };
    const schedule: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(chain[1]!), closed: [] }];
    expect(verifyConductCheckpointChain(linked(fork, [R1, R1]), schedule)).toBe(false);
    expect(verifyConductCheckpointChain(linked(fork.slice(0, 1), [R1]), schedule)).toBe(false);
    // The anchored chain itself verifies.
    expect(verifyConductCheckpointChain(linked(chain, [R0, R0, R1]), schedule)).toBe(true);
  });

  it("refuses a chain that diverges from its anchor: another root at the anchored height, or the anchor at another height", () => {
    const chain = chainOf(M, 4);
    const sibling = next(chain[0]!, 0n);
    const wrongRoot: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: { [M]: { height: 1n, root: conductCheckpointRoot(sibling) } }, closed: [] }];
    expect(verifyConductCheckpointChain(linked(chain, [R0, R0, R1, R1]), wrongRoot)).toBe(false);
    expect(() => requireConductContinuation(chain[2]!, { checkpoint: chain[1]!, endorsements: quorum(chain[1]!, R1) }, wrongRoot)).toThrow(/not the current epoch's anchor/);
    // The anchor names chain[1]'s root but height 2.
    const wrongHeight: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: { [M]: { height: 2n, root: conductCheckpointRoot(chain[1]!) } }, closed: [] }];
    expect(verifyConductCheckpointChain(linked(chain, [R0, R0, R1, R1]), wrongHeight)).toBe(false);
    expect(verifyConductCheckpointChain(linked(chain, [R0, R0, R0, R1]), wrongHeight)).toBe(false);
    expect(() => requireConductContinuation(chain[2]!, { checkpoint: chain[1]!, endorsements: [] }, wrongHeight)).toThrow(/anchors this mandate at or above/);
  });

  it("crosses two rotations in sequence through both anchors, and refuses a retired roster at any height after its epoch", () => {
    const chain = chainOf(M, 6);
    const schedule: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(chain[1]!), closed: [] }, { trust: R2, anchors: anchorAt(chain[3]!), closed: [] }];
    const honest = [R0, R0, R1, R1, R2, R2];
    expect(verifyConductCheckpointChain(linked(chain, honest), schedule)).toBe(true);
    expect(verifyConductCheckpointChain(linked(chain.slice(0, 4), honest), schedule)).toBe(true);
    expect(verifyConductCheckpointChain(linked(chain.slice(0, 3), honest), schedule)).toBe(false);
    for (let height = 2; height < chain.length; height += 1) {
      for (const retired of height < 4 ? [R0, R2] : [R0, R1]) {
        const rosters = honest.map((roster, i) => (i === height ? retired : roster));
        expect(verifyConductCheckpointChain(linked(chain, rosters), schedule), `height ${height}`).toBe(false);
      }
    }
    // Both rotations anchored at one tip.
    const atOnce: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(chain[1]!), closed: [] }, { trust: R2, anchors: anchorAt(chain[1]!), closed: [] }];
    expect(verifyConductCheckpointChain(linked(chain.slice(0, 3), [R0, R0, R2]), atOnce)).toBe(true);
    // A later epoch may not anchor below the earlier epoch's anchor.
    const backwards: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(chain[3]!), closed: [] }, { trust: R2, anchors: anchorAt(chain[1]!), closed: [] }];
    expect(verifyConductCheckpointChain(linked(chain, [R0, R0, R0, R0, R2, R2]), backwards)).toBe(false);
    // The endorser signs under the current epoch only: the middle epoch's roster is retired too.
    expect(() => requireConductContinuation(chain[5]!, { checkpoint: chain[4]!, endorsements: quorum(chain[4]!, R1) }, schedule)).toThrow(/predecessor carries no quorum/);
    expect(requireConductContinuation(chain[5]!, { checkpoint: chain[4]!, endorsements: quorum(chain[4]!, R2) }, schedule)).toEqual(R2);
  });

  it("P1: validates the schedule once per call, so verification is linear in links whatever the schedule's length", () => {
    const many: ConductTrustSchedule = Array.from({ length: 30 }, (_, e) => ({
      trust: { publicKeys: Array.from({ length: 7 }, (_, i) => keyOf(10 + e + i).publicKey), threshold: 4 }, anchors: {}, closed: [],
    }));
    const last = many.at(-1)!.trust;
    const signers = [39, 40, 41, 42].map(keyOf);
    const chain = chainOf(OTHER, 50).map(checkpoint => ({ checkpoint, endorsements: signers.map(k => ({ publicKey: k.publicKey, signature: sign(null, conductCheckpointDigest(checkpoint, last), k.privateKey).toString("hex") })) }));
    const timed = (schedule: ConductTrustSchedule) => {
      const start = performance.now();
      expect(verifyConductCheckpointChain(chain, schedule)).toBe(true);
      return performance.now() - start;
    };
    const one = timed([{ trust: last, anchors: {}, closed: [] }]);
    const thirty = timed(many);
    expect(thirty).toBeLessThan(3 * one + 500);
  });

  describe("closed mandates", () => {
    const sortedPair = [M, OTHER].sort();
    it("validates closed sets: sorted and distinct well-formed commitments, none in epoch 0, none anchored in the same epoch, never anchored again", () => {
      const c = genesisOf(M);
      const valid: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: {}, closed: sortedPair }, { trust: R2, anchors: {}, closed: [] }];
      expect(snapshotConductTrustSchedule(valid)).toEqual(valid);
      const invalid: Record<string, unknown> = {
        "epoch 0 closes": [{ trust: R0, anchors: {}, closed: [M] }],
        "a missing closed set": [{ trust: R0, anchors: {} }],
        unsorted: [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: {}, closed: [...sortedPair].reverse() }],
        "a duplicate": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: {}, closed: [M, M] }],
        "a malformed commitment": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: {}, closed: ["AB".repeat(32)] }],
        "anchored and closed in one epoch": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(c), closed: [M] }],
        "resurrected by a later anchor": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: {}, closed: [M] }, { trust: R2, anchors: anchorAt(c), closed: [] }],
        "resurrected two rotations later": [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: {}, closed: [M] }, { trust: R2, anchors: {}, closed: [] },
          { trust: rosterOf(1), anchors: anchorAt(c), closed: [] }],
      };
      for (const [label, schedule] of Object.entries(invalid)) {
        expect(() => snapshotConductTrustSchedule(schedule as ConductTrustSchedule), label).toThrow(TypeError);
        expect(verifyConductCheckpointChain(linked([c], [R0]), schedule as ConductTrustSchedule), label).toBe(false);
      }
    });

    it("refuses a restarted genesis of a closed mandate at the endorser and in the chain, two rotations later too; an unrelated new mandate is live", () => {
      const old = chainOf(M, 2);
      const restart = chainOf(M, 2).map(c => ({ ...c, guardRunId: "restart" }));
      restart[1] = { ...restart[1]!, predecessorRoot: conductCheckpointRoot(restart[0]!) };
      const fresh = chainOf(OTHER, 2);
      const once: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: {}, closed: [M] }];
      const twice: ConductTrustSchedule = [...once, { trust: R2, anchors: {}, closed: [] }];
      for (const [schedule, current] of [[once, R1], [twice, R2]] as const) {
        expect(() => requireConductContinuation(restart[0]!, null, schedule)).toThrow(/was closed at a trust rotation/);
        expect(() => requireConductContinuation(restart[1]!, { checkpoint: restart[0]!, endorsements: quorum(restart[0]!, current) }, schedule)).toThrow(/was closed at a trust rotation/);
        expect(verifyConductCheckpointChain(linked(restart, [current, current]), schedule)).toBe(false);
        expect(verifyConductCheckpointChain(linked(restart.slice(0, 1), [current]), schedule)).toBe(false);
        // The closed chain itself ends before the epoch that closed it.
        expect(verifyConductCheckpointChain(linked(old, [R0, R0]), schedule)).toBe(false);
        expect(requireConductContinuation(fresh[0]!, null, schedule)).toEqual(current);
        expect(verifyConductCheckpointChain(linked(fresh, [current, current]), schedule)).toBe(true);
      }
    });

    it("refuses a genesis for a mandate any epoch anchored, even when the current epoch omits it", () => {
      const chain = chainOf(M, 2);
      const fork = chainOf(M, 1).map(c => ({ ...c, guardRunId: "fork" }));
      // Epoch 2 omits the mandate epoch 1 anchored: an incomplete rotation.
      const omitted: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(chain[1]!), closed: [] }, { trust: R2, anchors: {}, closed: [] }];
      expect(() => requireConductContinuation(fork[0]!, null, omitted)).toThrow(/anchored at a trust rotation/);
      expect(verifyConductCheckpointChain(linked(fork, [R2]), omitted)).toBe(false);
      const anchored: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(chain[1]!), closed: [] }];
      expect(() => requireConductContinuation(fork[0]!, null, anchored)).toThrow(/anchor/);
    });
  });

  describe("rotating a roster that keeps keys", () => {
    it("F2: refuses a later anchor of one mandate below an earlier one, or at its height with another root; re-anchoring the same tip is accepted", () => {
      const chain = chainOf(M, 4);
      const sibling = next(chain[0]!, 0n);
      const schedule = (first: ConductCheckpointV1, second: ConductCheckpointV1): ConductTrustSchedule =>
        [{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(first), closed: [] }, { trust: R2, anchors: anchorAt(second), closed: [] }];
      for (const [label, invalid] of [["lower", schedule(chain[3]!, chain[1]!)], ["same height, other root", schedule(chain[1]!, sibling)]] as const) {
        expect(() => snapshotConductTrustSchedule(invalid), label).toThrow(TypeError);
        expect(() => requireConductContinuation(chain[2]!, { checkpoint: chain[1]!, endorsements: [] }, invalid), label).toThrow(TypeError);
      }
      for (const valid of [schedule(chain[1]!, chain[1]!), schedule(chain[1]!, chain[3]!)]) expect(snapshotConductTrustSchedule(valid)).toEqual(valid);
      // Another mandate's anchors are not compared with this one's.
      expect(snapshotConductTrustSchedule([{ trust: R0, anchors: {}, closed: [] }, { trust: R1, anchors: anchorAt(chain[3]!), closed: [] },
        { trust: R2, anchors: anchorAt(chainOf(OTHER, 1)[0]!), closed: [] }])).toHaveLength(3);
    });

    it("F1: a kept key's claim is the body digest, which no policy changes; its signature stays bound to its policy, so old-policy signatures never count under the new one", () => {
      const chain = chainOf(M, 2);
      const kept: ConductCheckpointTrust = { publicKeys: [R0.publicKeys[0]!, R0.publicKeys[1]!, R1.publicKeys[0]!], threshold: 2 };
      const schedule: ConductTrustSchedule = [{ trust: R0, anchors: {}, closed: [] }, { trust: kept, anchors: anchorAt(chain[0]!), closed: [] }];
      expect(Buffer.from(conductCheckpointBodyDigest(chain[1]!)).equals(Buffer.from(conductCheckpointBodyDigest({ ...chain[1]! })))).toBe(true);
      expect(Buffer.from(conductCheckpointDigest(chain[1]!, R0)).equals(Buffer.from(conductCheckpointDigest(chain[1]!, kept)))).toBe(false);
      // The two kept keys signed height 1 under the outgoing policy: no signer under the new one.
      const old = quorum(chain[1]!, R0);
      expect(conductCheckpointSigners(chain[1]!, kept, old).size).toBe(0);
      expect(verifyConductCheckpointChain([...linked(chain.slice(0, 1), [R0]), { checkpoint: chain[1]!, endorsements: old }], schedule)).toBe(false);
      // The same keys re-sign the same body under the new policy, and the chain continues.
      expect(requireConductContinuation(chain[1]!, { checkpoint: chain[0]!, endorsements: [] }, schedule)).toEqual(kept);
      expect(verifyConductCheckpointChain([...linked(chain.slice(0, 1), [R0]), { checkpoint: chain[1]!, endorsements: [...old, ...quorum(chain[1]!, kept)] }], schedule)).toBe(true);
    });
  });
});
