import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getGenesisHash } from "@fluxpointstudios/orynq-sdk-process-trace";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointDigest, conductCheckpointRoot, conductVerifierKeysDigest, endorseConductCheckpoint,
  verifyConductCheckpoint, verifyConductCheckpointChain, type ConductCheckpointV1, type ConductCheckpointTrust, type ConductCheckpointSignature,
  type ConductEndorser, type ConductEndorsementEvidence, type ConductReplayCursor, type ConductReplayLedgerView, type MandateV1,
  bytesToHex, decodeMandate, hexToBytes, mandateAtomsCommitment, mandateCommitmentHex,
} from "../src/index.js";

const fromSeed = (seed: number) => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8",
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { privateKey, publicKey };
};
const keys = [fromSeed(1), fromSeed(2), fromSeed(3)];
const trust: ConductCheckpointTrust = { publicKeys: keys.slice(0, 2).map(k => k.publicKey), threshold: 2 };
const three: ConductCheckpointTrust = { publicKeys: keys.map(k => k.publicKey), threshold: 2 };
// Cap 9: the first checkpoint approves 5 in window 0.
const checkpoint: ConductCheckpointV1 = {
  network: "preprod", contractAddress: "11".repeat(32), provider: "vm-test", guardRunId: "run-1",
  mandateCommitment: "22".repeat(32), height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR,
  end: { traceRoot: "44".repeat(32), nextGuardSequence: 1n, nextTraceSequence: 4n, windowIndex: 0n, spent: 5n, lastTimestamp: 2n, lastGuardClock: 2n },
  verifierKeysDigest: "55".repeat(32), measurementDigest: "66".repeat(32),
};
const second: ConductCheckpointV1 = {
  ...checkpoint, contractAddress: "12".repeat(32), height: 1n, predecessorRoot: conductCheckpointRoot(checkpoint), start: checkpoint.end,
  end: { traceRoot: "45".repeat(32), nextGuardSequence: 2n, nextTraceSequence: 5n, windowIndex: 0n, spent: 9n, lastTimestamp: 3n, lastGuardClock: 3n },
};
function signBy(keyIndex: number, policy = trust, c = checkpoint): ConductCheckpointSignature {
  const { publicKey, privateKey } = keys[keyIndex]!;
  return { publicKey, signature: sign(null, conductCheckpointDigest(c, policy), privateKey).toString("hex") };
}
afterEach(() => vi.restoreAllMocks());

const quorum = (c: ConductCheckpointV1, policy = three) => [signBy(0, policy, c), signBy(1, policy, c)];

// Every checkpoint that differs from `c` in exactly one field, by label.
function rebindings(c: ConductCheckpointV1): [string, ConductCheckpointV1][] {
  const moved = (value: string | bigint) => typeof value === "bigint" ? value + 1n : /^[0-9a-f]{64}$/.test(value) ? "00".repeat(31) + "01" : value + "-different";
  const out: [string, ConductCheckpointV1][] = [];
  for (const [field, value] of Object.entries(c)) {
    if (typeof value === "object") {
      for (const [inner, innerValue] of Object.entries(value as ConductReplayCursor)) {
        out.push([`${field}.${inner}`, { ...c, [field]: { ...value, [inner]: moved(innerValue) } }]);
      }
    } else out.push([field, { ...c, [field]: moved(value) }]);
  }
  return out;
}

describe("conduct checkpoint endorsement", () => {
  it("accepts an exact 2-of-2 checkpoint with an order-independent roster", () => {
    const endorsements = [signBy(1), signBy(0)];
    const reordered = { ...trust, publicKeys: [...trust.publicKeys].reverse() };
    expect(verifyConductCheckpoint(checkpoint, reordered, endorsements, null)).toBe(true);
    expect(conductCheckpointDigest(checkpoint, trust)).toEqual(conductCheckpointDigest(checkpoint, reordered));
  });

  it("matches the canonical root and digest fixtures and accepts two members of a three-key roster", () => {
    expect(conductCheckpointRoot(checkpoint)).toBe("2179c8e1e94c1f997483c76fdb8d354d5a561cbd83dde0d0dc559cd21c3bf30b");
    expect(Buffer.from(conductCheckpointDigest(checkpoint, trust)).toString("hex"))
      .toBe("c7f451b6653a6422028b20fe4153a95ff11767d75f5ba69615f8da564e030aa3");
    expect(verifyConductCheckpoint(checkpoint, three, [signBy(2, three), signBy(1, three)], null)).toBe(true);
  });

  it("refuses insufficient, duplicate, outside-roster and forged endorsements", () => {
    const [one, two] = [signBy(0), signBy(1)];
    expect(verifyConductCheckpoint(checkpoint, trust, [one], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, one], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, signBy(2)], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, { ...two, signature: one.signature }], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, { ...two, publicKey: two.publicKey.toUpperCase() }], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, { ...two, signature: two.signature.toUpperCase() }], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, null as never, "x" as never], null)).toBe(false);
  });

  it("counts distinct valid roster signatures, so no extra entry vetoes a quorum", () => {
    const [one, two] = [signBy(0, three), signBy(1, three)];
    const elsewhere = { ...checkpoint, end: { ...checkpoint.end, traceRoot: "77".repeat(32) } };
    const thirdElsewhere = signBy(2, three, elsewhere);
    const outsider = fromSeed(4);
    const extras: Record<string, ConductCheckpointSignature | null> = {
      "a signature over another root": thirdElsewhere,
      "a duplicate": one,
      "a malformed signature": { publicKey: keys[2]!.publicKey, signature: "zz" },
      "an off-roster key": { publicKey: outsider.publicKey, signature: sign(null, conductCheckpointDigest(checkpoint, three), outsider.privateKey).toString("hex") },
      "a non-canonical key": { ...signBy(2, three), publicKey: keys[2]!.publicKey.toUpperCase() },
      "a non-object": null,
    };
    for (const [label, extra] of Object.entries(extras)) {
      expect(verifyConductCheckpoint(checkpoint, three, [one, two, extra as ConductCheckpointSignature], null), `${label} after`).toBe(true);
      expect(verifyConductCheckpoint(checkpoint, three, [extra as ConductCheckpointSignature, one, two], null), `${label} before`).toBe(true);
    }
    expect(verifyConductCheckpoint(checkpoint, three, [one, two, signBy(2, three), signBy(2, three), one], null)).toBe(true);
    expect(verifyConductCheckpoint(checkpoint, three, [thirdElsewhere, one, one, { ...two, signature: one.signature }], null)).toBe(false);
  });

  it("bounds its work: an over-length list is refused before any verification, and a counted key is not verified again", () => {
    const verify = vi.spyOn(ed25519, "verify");
    const [one, two, other] = [signBy(0, three), signBy(1, three), signBy(2, three)];
    expect(verifyConductCheckpoint(checkpoint, three, Array.from({ length: 7 }, () => one), null)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(verifyConductCheckpoint(checkpoint, three, [one, one, one, one, one, two], null)).toBe(true);
    expect(verify).toHaveBeenCalledTimes(2);
    verify.mockClear();
    // A key whose first entry fails is still counted by a later valid one: no entry vetoes a quorum.
    const elsewhere = signBy(0, three, { ...checkpoint, guardRunId: "other" });
    expect(verifyConductCheckpoint(checkpoint, three, [elsewhere, other, one], null)).toBe(true);
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it("reads each entry's key and signature once, so a getter cannot count one signature as several roster keys", () => {
    // Each entry names a different roster key on each read, but carries key 0's signature.
    const shifting = (names: readonly string[]) => {
      let reads = 0;
      return { get publicKey() { return names[Math.min(reads++, names.length - 1)]!; }, signature: signBy(0, three).signature };
    };
    const [k0, k1, k2] = keys.map(k => k.publicKey) as [string, string, string];
    const entries = [shifting([k1, k0, k1, k0, k1]), shifting([k2, k0, k2, k0, k2])];
    expect(verifyConductCheckpoint(checkpoint, three, entries as never, null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, three, [shifting([k0, k1]), shifting([k0, k2])] as never, null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, three, [shifting([k0, k1, k0, k1]), signBy(1, three)] as never, null)).toBe(true);
  });

  it("refuses rebindings of every context field, cursor field and trust policy", () => {
    const endorsements = quorum(second);
    expect(verifyConductCheckpoint(second, three, endorsements, checkpoint)).toBe(true);
    for (const [field, changed] of rebindings(second)) {
      expect(verifyConductCheckpoint(changed, three, endorsements, checkpoint), field).toBe(false);
    }
    expect(verifyConductCheckpoint(second, { ...three, threshold: 3 }, endorsements, checkpoint)).toBe(false);
    expect(verifyConductCheckpoint(second, { ...three, publicKeys: [...three.publicKeys, fromSeed(4).publicKey], threshold: 3 }, endorsements, checkpoint)).toBe(false);
  });

  it("rejects a low-order signature point and an out-of-range scalar", () => {
    const first = signBy(0);
    const two = signBy(1);
    for (const signature of ["01".padEnd(64, "0") + two.signature.slice(64), two.signature.slice(0, 64) + "ff".repeat(32)]) {
      expect(verifyConductCheckpoint(checkpoint, trust, [first, { ...two, signature }], null)).toBe(false);
    }
  });

  it("rejects malformed and low-order public keys as trust roots", () => {
    for (const publicKey of ["01".padEnd(64, "0"), "00".repeat(32), "ff".repeat(32)]) {
      const invalid = { publicKeys: [publicKey], threshold: 1 };
      expect(() => conductCheckpointDigest(checkpoint, invalid)).toThrow();
      expect(verifyConductCheckpoint(checkpoint, invalid, [{ publicKey, signature: "00".repeat(64) }], null)).toBe(false);
    }
    expect(() => conductCheckpointDigest(checkpoint, { publicKeys: [keys[0]!.publicKey, keys[0]!.publicKey], threshold: 2 })).toThrow();
    expect(() => conductCheckpointDigest(checkpoint, { publicKeys: [], threshold: 0 })).toThrow();
  });

  it("requires a threshold above half the roster, so any two quorums share an endorser", () => {
    const four = keys.map(k => k.publicKey).concat(fromSeed(4).publicKey);
    for (const [publicKeys, threshold] of [[four.slice(0, 2), 1], [four, 2], [four.slice(0, 1), 0]] as const) {
      expect(() => conductCheckpointDigest(checkpoint, { publicKeys, threshold }), `${threshold} of ${publicKeys.length}`).toThrow(/threshold/);
    }
    for (const [publicKeys, threshold] of [[four.slice(0, 1), 1], [four.slice(0, 3), 2], [four, 3], [four, 4]] as const) {
      expect(conductCheckpointDigest(checkpoint, { publicKeys, threshold })).toHaveLength(32);
    }
  });
});

describe("conduct checkpoint chain", () => {
  it("starts every mandate at one fixed genesis: the canonical trace origin, guard sequence 0 and no spend", async () => {
    expect(CONDUCT_GENESIS_CURSOR).toEqual({
      traceRoot: await getGenesisHash(), nextGuardSequence: 0n, nextTraceSequence: 0n, windowIndex: 0n, spent: 0n, lastTimestamp: 0n, lastGuardClock: 0n,
    });
    expect(CONDUCT_CHAIN_GENESIS_ROOT).toBe("00".repeat(32));
    expect(Object.isFrozen(CONDUCT_GENESIS_CURSOR)).toBe(true);
    for (const [field, changed] of rebindings(checkpoint).filter(([field]) => field.startsWith("start.") || field === "predecessorRoot")) {
      expect(() => conductCheckpointRoot(changed), field).toThrow(/genesis/);
      expect(verifyConductCheckpoint(changed, three, quorum(checkpoint), null), field).toBe(false);
    }
  });

  it("refuses a checkpoint above the genesis whose predecessor root, height or start state is not its predecessor's", () => {
    expect(() => conductCheckpointRoot({ ...second, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT })).toThrow(/genesis/);
    expect(verifyConductCheckpoint(second, three, quorum(second), null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, three, quorum(checkpoint), second)).toBe(false);
    // Each variant carries a valid quorum over its own bytes: endorsement does not stand in for continuity.
    const broken: Record<string, ConductCheckpointV1> = {
      "spend restarted at zero": { ...second, start: { ...checkpoint.end, spent: 0n } },
      "guard sequence restarted at zero": { ...second, start: { ...checkpoint.end, nextGuardSequence: 0n } },
      "the predecessor's start state": { ...second, start: CONDUCT_GENESIS_CURSOR },
      "another trace root": { ...second, start: { ...checkpoint.end, traceRoot: "99".repeat(32) } },
      "a skipped height": { ...second, height: 2n },
      "a repeated height": { ...second, height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR },
      "another predecessor root": { ...second, predecessorRoot: "98".repeat(32) },
      "another mandate": { ...second, mandateCommitment: "23".repeat(32) },
    };
    for (const [label, variant] of Object.entries(broken)) {
      const signed = quorum(variant);
      expect(verifyConductCheckpoint(variant, three, signed, checkpoint), label).toBe(false);
      expect(verifyConductCheckpointChain([{ checkpoint, endorsements: quorum(checkpoint) }, { checkpoint: variant, endorsements: signed }], three), label).toBe(false);
    }
  });

  it("verifies a chain from the genesis and only where every link carries a quorum", () => {
    const links = [{ checkpoint, endorsements: quorum(checkpoint) }, { checkpoint: second, endorsements: quorum(second) }];
    expect(verifyConductCheckpointChain(links, three)).toBe(true);
    expect(verifyConductCheckpoint(second, three, quorum(second), checkpoint)).toBe(true);
    expect(verifyConductCheckpointChain(links.slice(0, 1), three)).toBe(true);
    expect(verifyConductCheckpointChain([], three)).toBe(false);
    expect(verifyConductCheckpointChain(links.slice(1), three)).toBe(false);
    expect(verifyConductCheckpointChain([links[0]!, { checkpoint: second, endorsements: quorum(second).slice(1) }], three)).toBe(false);
    expect(verifyConductCheckpointChain([{ checkpoint, endorsements: [signBy(0, three)] }, links[1]!], three)).toBe(false);
    expect(verifyConductCheckpointChain([links[1]!, links[0]!], three)).toBe(false);
  });
});

describe("conduct checkpoint endorser", () => {
  // The replay's verifier keys as the endorser pins them; the bytes stand in for keys, which the digest does not parse.
  const KEYS = { st_ea: Uint8Array.of(1), st_pa: Uint8Array.of(2), st_pd4: Uint8Array.of(3) };
  const pinned = conductVerifierKeysDigest(KEYS);
  const vectors = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/mandate-vectors.json"), "utf8")) as { valid: { cborHex: string }[] };
  const MANDATE = decodeMandate(hexToBytes(vectors.valid[0]!.cborHex));
  const atomsOf = (m: MandateV1) => bytesToHex(mandateAtomsCommitment(m));
  const first: ConductCheckpointV1 = { ...checkpoint, mandateCommitment: mandateCommitmentHex(MANDATE), verifierKeysDigest: pinned };
  const next: ConductCheckpointV1 = { ...second, mandateCommitment: first.mandateCommitment, predecessorRoot: conductCheckpointRoot(first), verifierKeysDigest: pinned };
  // The ledger as an endorser reads it once `c` replayed: its sealed start and its working fields at `c`'s end.
  const ledgerOf = (c: ConductCheckpointV1, change: Partial<ConductReplayLedgerView> = {}): ConductReplayLedgerView => ({
    contractAddress: c.contractAddress, mandateAtoms: atomsOf(MANDATE), height: c.height, predecessorRoot: c.predecessorRoot, start: c.start,
    current: c.end, complete: true, verifierKeys: KEYS, maintenanceCommittee: [], ...change,
  });
  const linkOf = (c: ConductCheckpointV1) => ({ checkpoint: c, endorsements: quorum(c) });
  // What the endorser holds for `c`: the named mandate, its ledger read, and its predecessor with that one's quorum.
  const evidenceOf = (c: ConductCheckpointV1, change: Partial<ConductEndorsementEvidence> = {}): ConductEndorsementEvidence => ({
    mandate: MANDATE, ledger: ledgerOf(c), predecessor: c.height === 0n ? null : linkOf(first), ...change,
  });
  // An endorser whose claim record is `endorsed`, and which counts its claims.
  const endorser = (index: number, endorsed = new Map<string, string>()) => {
    const e = {
      publicKey: keys[index]!.publicKey, verifierKeysDigest: pinned, endorsed, claims: 0,
      claim: (position: string, root: string) => {
        e.claims += 1;
        if (!endorsed.has(position)) endorsed.set(position, root);
        return endorsed.get(position)!;
      },
      sign: async (digest: Uint8Array) => new Uint8Array(sign(null, digest, keys[index]!.privateKey)),
    };
    return e satisfies ConductEndorser;
  };
  const refusedBeforeClaim = async (c: ConductCheckpointV1, evidence: ConductEndorsementEvidence, refusal: RegExp, label: string) => {
    const e = endorser(0);
    await expect(endorseConductCheckpoint(e, c, three, evidence), label).rejects.toThrow(refusal);
    expect(e.claims, label).toBe(0);
  };

  it("digests the verifier keys by circuit name, in name order", () => {
    expect(conductVerifierKeysDigest(KEYS)).toBe("949576239e865f2b2e97fc9d0ed3b149a998683be6767a19850157626b777be9");
    expect(conductVerifierKeysDigest({ st_pd4: KEYS.st_pd4, st_pa: KEYS.st_pa, st_ea: KEYS.st_ea })).toBe(pinned);
    expect(conductVerifierKeysDigest({ ...KEYS, st_pa: Uint8Array.of(9) })).not.toBe(pinned);
    expect(conductVerifierKeysDigest({ ...KEYS, st_extra: Uint8Array.of(4) })).not.toBe(pinned);
    expect(() => conductVerifierKeysDigest({ "": Uint8Array.of(1) })).toThrow();
    expect(() => conductVerifierKeysDigest({ st_pa: "02" as never })).toThrow();
  });

  it("signs a checkpoint that follows its endorsed predecessor and matches the mandate and the ledger, and the signatures form a quorum", async () => {
    const [a, b] = [endorser(0), endorser(1)];
    const opening = await Promise.all([a, b].map(e => endorseConductCheckpoint(e, first, three, evidenceOf(first))));
    expect(verifyConductCheckpoint(first, three, opening, null)).toBe(true);
    const following = await Promise.all([a, b].map(e => endorseConductCheckpoint(e, next, three, evidenceOf(next, { predecessor: { checkpoint: first, endorsements: opening } }))));
    expect(verifyConductCheckpointChain([{ checkpoint: first, endorsements: opening }, { checkpoint: next, endorsements: following }], three)).toBe(true);
    expect([...a.endorsed]).toEqual([[`${first.mandateCommitment}:0`, conductCheckpointRoot(first)], [`${first.mandateCommitment}:1`, conductCheckpointRoot(next)]]);
  });

  it("refuses, before claiming, a deployment whose sealed atoms are not the named mandate's, at height 0 and height 1", async () => {
    const raised: MandateV1 = { ...MANDATE, spendCap: { ...MANDATE.spendCap, amount: 1000n * MANDATE.spendCap.amount } };
    const rewindowed: MandateV1 = { ...MANDATE, spendCap: { ...MANDATE.spendCap, windowSeconds: 2n * MANDATE.spendCap.windowSeconds } };
    for (const [label, other] of [["a raised cap", raised], ["another window", rewindowed]] as const) {
      // The rogue deployment's atoms commit the cap or window it wants under the named mandate's commitment, as the
      // circuits take them; an atoms commitment over the other mandate itself differs too.
      for (const c of [first, next]) {
        await refusedBeforeClaim(c, evidenceOf(c, { ledger: ledgerOf(c, { mandateAtoms: atomsOf(other) }) }), /deployed for other mandate atoms/, `${label} at height ${c.height}`);
      }
      // A deployment and a mandate that agree with each other, under a checkpoint that names the original mandate.
      await refusedBeforeClaim(first, evidenceOf(first, { mandate: other, ledger: ledgerOf(first, { mandateAtoms: atomsOf(other) }) }), /not the one the checkpoint names/, `${label} given as the mandate`);
    }
  });

  it("refuses, before claiming, a checkpoint above the genesis whose predecessor lacks a quorum under the same trust", async () => {
    const lone = { checkpoint: first, endorsements: quorum(first).slice(0, 1) };
    const otherTrust = { checkpoint: first, endorsements: [signBy(0, trust, first), signBy(1, trust, first)] };
    const forkQuorum = { checkpoint: first, endorsements: quorum({ ...first, end: { ...first.end, traceRoot: "46".repeat(32) } }) };
    for (const [label, predecessor] of [["no predecessor", null], ["one endorsement", lone], ["another trust policy", otherTrust], ["a quorum over another root", forkQuorum]] as const) {
      await refusedBeforeClaim(next, evidenceOf(next, { predecessor }), /predecessor/, label);
    }
    await refusedBeforeClaim(first, evidenceOf(first, { predecessor: linkOf(first) }), /predecessor/, "a predecessor given at height 0");
  });

  it("refuses, before claiming, a ledger whose sealed start, height or predecessor root is not the checkpoint's", async () => {
    const deployedAt: [string, ConductCheckpointV1, ConductReplayLedgerView][] = [
      ["spend restarted at zero (height 1)", next, ledgerOf(next, { start: { ...next.start, spent: 0n } })],
      ["a trace root past an earlier approval (height 0)", first, ledgerOf(first, { start: { ...CONDUCT_GENESIS_CURSOR, traceRoot: "47".repeat(32) } })],
      ["guard sequence 1 (height 0)", first, ledgerOf(first, { start: { ...CONDUCT_GENESIS_CURSOR, nextGuardSequence: 1n } })],
      ["another height", next, ledgerOf(next, { height: 2n })],
      ["another predecessor root", next, ledgerOf(next, { predecessorRoot: "98".repeat(32) })],
    ];
    for (const [label, c, ledger] of deployedAt) await refusedBeforeClaim(c, evidenceOf(c, { ledger }), /deployed/, label);
  });

  it("refuses, before claiming, a ledger whose replay did not complete at the checkpoint's end", async () => {
    for (const [label, ledger] of [
      ["incomplete", ledgerOf(first, { complete: false })],
      ["another end spend", ledgerOf(first, { current: { ...first.end, spent: 4n } })],
      ["another end root", ledgerOf(first, { current: { ...first.end, traceRoot: "46".repeat(32) } })],
      ["another contract", ledgerOf(first, { contractAddress: "15".repeat(32) })],
    ] as const) await refusedBeforeClaim(first, evidenceOf(first, { ledger }), /ledger/, label);
  });

  it("refuses, before claiming, verifier keys other than the pinned ones and a maintenance committee that could replace them", async () => {
    const cases: [string, ConductCheckpointV1, ConductReplayLedgerView, RegExp][] = [
      ["a swapped key on the ledger", first, ledgerOf(first, { verifierKeys: { ...KEYS, st_pa: Uint8Array.of(9) } }), /verifier keys/],
      ["an extra operation on the ledger", first, ledgerOf(first, { verifierKeys: { ...KEYS, st_extra: Uint8Array.of(4) } }), /verifier keys/],
      ["a checkpoint naming other keys", { ...first, verifierKeysDigest: "77".repeat(32) }, ledgerOf(first), /verifier keys/],
      ["a maintenance committee", first, ledgerOf(first, { maintenanceCommittee: ["ab".repeat(32)] }), /maintenance/],
    ];
    for (const [label, c, ledger, refusal] of cases) await refusedBeforeClaim(c, evidenceOf(c, { ledger }), refusal, label);
  });

  it("never signs two roots at one mandate and height, and re-signs the same root at another deployment", async () => {
    const a = endorser(0);
    await endorseConductCheckpoint(a, first, three, evidenceOf(first));
    const redeployed = { ...first, contractAddress: "13".repeat(32) };
    expect(verifyConductCheckpoint(redeployed, three, [await endorseConductCheckpoint(a, redeployed, three, evidenceOf(redeployed)), signBy(1, three, redeployed)], null)).toBe(true);
    // The split-checkpoint attack: a second guard log's approval of 5, also from the genesis, at height 0.
    const fork = { ...first, contractAddress: "14".repeat(32), end: { ...first.end, traceRoot: "46".repeat(32), lastTimestamp: 3n, lastGuardClock: 3n } };
    await expect(endorseConductCheckpoint(a, fork, three, evidenceOf(fork))).rejects.toThrow(/already endorsed another checkpoint/);
    expect([...a.endorsed.values()]).toEqual([conductCheckpointRoot(first)]);
  });

  it("with a majority threshold, honest endorsers let at most one root per height reach a quorum", async () => {
    const honest = [endorser(0), endorser(1), endorser(2)];
    const fork = { ...first, end: { ...first.end, traceRoot: "46".repeat(32) } };
    const left = await Promise.all([0, 1].map(i => endorseConductCheckpoint(honest[i]!, first, three, evidenceOf(first))));
    expect(verifyConductCheckpoint(first, three, left, null)).toBe(true);
    const right = [await endorseConductCheckpoint(honest[2]!, fork, three, evidenceOf(fork))];
    for (const i of [0, 1]) await expect(endorseConductCheckpoint(honest[i]!, fork, three, evidenceOf(fork))).rejects.toThrow(/already endorsed another checkpoint/);
    expect(verifyConductCheckpoint(fork, three, [...right, ...left], null)).toBe(false);
  });

  it("refuses to sign off the roster, out of chain order, before recording the root, or with a bad signer", async () => {
    await expect(endorseConductCheckpoint({ ...endorser(0), publicKey: fromSeed(4).publicKey }, first, three, evidenceOf(first))).rejects.toThrow(/roster/);
    const reset = { ...next, start: { ...first.end, spent: 0n } };
    await expect(endorseConductCheckpoint(endorser(0), reset, three, evidenceOf(reset))).rejects.toThrow(/predecessor/);
    let signed = 0;
    const unrecorded = { ...endorser(0), claim: async () => { throw new Error("disk full"); }, sign: async () => { signed += 1; return new Uint8Array(64); } };
    await expect(endorseConductCheckpoint(unrecorded, first, three, evidenceOf(first))).rejects.toThrow(/disk full/);
    expect(signed).toBe(0);
    await expect(endorseConductCheckpoint({ ...endorser(0), sign: async () => new Uint8Array(64) }, first, three, evidenceOf(first))).rejects.toThrow(/signature/);
    await expect(endorseConductCheckpoint({ ...endorser(0), sign: async (digest: Uint8Array) => new Uint8Array(sign(null, digest, keys[1]!.privateKey)) }, first, three, evidenceOf(first))).rejects.toThrow(/signature/);
  });
});
