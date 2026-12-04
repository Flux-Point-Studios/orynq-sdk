import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { getGenesisHash } from "@fluxpointstudios/orynq-sdk-process-trace";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authorizeConductCheckpoint, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointBodyDigest, conductCheckpointDigest,
  conductCheckpointFollows, conductCheckpointRoot, conductCheckpointSigners, conductCursorsEqual, conductOperatorSigned, conductTrustDigest,
  conductVerifierKeysDigest, verifyConductCheckpoint, verifyConductCheckpointChain,
  type ConductCheckpointV1, type ConductCheckpointTrust, type ConductTrustSchedule, type ConductCheckpointSignature, type ConductReplayCursor, type ConductSigner,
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
// A one-epoch schedule under `policy` serving the fixture checkpoints' mandate.
const ORDER_8_POINT = "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a";
const under = (policy: ConductCheckpointTrust): ConductTrustSchedule => [{ network: "preprod", trust: policy, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }];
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
    expect(verifyConductCheckpoint(checkpoint, under(reordered), endorsements, null)).toBe(true);
    expect(conductCheckpointDigest(checkpoint, trust)).toEqual(conductCheckpointDigest(checkpoint, reordered));
  });

  it("matches the canonical root and digest fixtures and accepts two members of a three-key roster", () => {
    expect(conductCheckpointRoot(checkpoint)).toBe("2179c8e1e94c1f997483c76fdb8d354d5a561cbd83dde0d0dc559cd21c3bf30b");
    expect(Buffer.from(conductCheckpointDigest(checkpoint, trust)).toString("hex"))
      .toBe("c7f451b6653a6422028b20fe4153a95ff11767d75f5ba69615f8da564e030aa3");
    expect(verifyConductCheckpoint(checkpoint, under(three), [signBy(2, three), signBy(1, three)], null)).toBe(true);
  });

  it("refuses insufficient, duplicate, outside-roster and forged endorsements", () => {
    const [one, two] = [signBy(0), signBy(1)];
    expect(verifyConductCheckpoint(checkpoint, under(trust), [one], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(trust), [one, one], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(trust), [one, signBy(2)], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(trust), [one, { ...two, signature: one.signature }], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(trust), [one, { ...two, publicKey: two.publicKey.toUpperCase() }], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(trust), [one, { ...two, signature: two.signature.toUpperCase() }], null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(trust), [one, null as never, "x" as never], null)).toBe(false);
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
      expect(verifyConductCheckpoint(checkpoint, under(three), [one, two, extra as ConductCheckpointSignature], null), `${label} after`).toBe(true);
      expect(verifyConductCheckpoint(checkpoint, under(three), [extra as ConductCheckpointSignature, one, two], null), `${label} before`).toBe(true);
    }
    expect(verifyConductCheckpoint(checkpoint, under(three), [one, two, signBy(2, three), signBy(2, three), one], null)).toBe(true);
    expect(verifyConductCheckpoint(checkpoint, under(three), [thirdElsewhere, one, one, { ...two, signature: one.signature }], null)).toBe(false);
  });

  it("bounds its work: an over-length list is refused before any verification, and a counted key is not verified again", () => {
    const verify = vi.spyOn(ed25519, "verify");
    const [one, two, other] = [signBy(0, three), signBy(1, three), signBy(2, three)];
    expect(verifyConductCheckpoint(checkpoint, under(three), Array.from({ length: 7 }, () => one), null)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(verifyConductCheckpoint(checkpoint, under(three), [one, one, one, one, one, two], null)).toBe(true);
    expect(verify).toHaveBeenCalledTimes(2);
    verify.mockClear();
    // A key whose first entry fails is still counted by a later valid one: no entry vetoes a quorum.
    const elsewhere = signBy(0, three, { ...checkpoint, guardRunId: "other" });
    expect(verifyConductCheckpoint(checkpoint, under(three), [elsewhere, other, one], null)).toBe(true);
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
    expect(verifyConductCheckpoint(checkpoint, under(three), entries as never, null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(three), [shifting([k0, k1]), shifting([k0, k2])] as never, null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(three), [shifting([k0, k1, k0, k1]), signBy(1, three)] as never, null)).toBe(true);
  });

  it("refuses rebindings of every context field, cursor field and trust policy", () => {
    const endorsements = quorum(second);
    expect(verifyConductCheckpoint(second, under(three), endorsements, checkpoint)).toBe(true);
    for (const [field, changed] of rebindings(second)) {
      expect(verifyConductCheckpoint(changed, under(three), endorsements, checkpoint), field).toBe(false);
    }
    expect(verifyConductCheckpoint(second, under({ ...three, threshold: 3 }), endorsements, checkpoint)).toBe(false);
    expect(verifyConductCheckpoint(second, under({ ...three, publicKeys: [...three.publicKeys, fromSeed(4).publicKey], threshold: 3 }), endorsements, checkpoint)).toBe(false);
  });

  it("rejects a low-order signature point and an out-of-range scalar", () => {
    const first = signBy(0);
    const two = signBy(1);
    for (const signature of ["01".padEnd(64, "0") + two.signature.slice(64), two.signature.slice(0, 64) + "ff".repeat(32)]) {
      expect(verifyConductCheckpoint(checkpoint, under(trust), [first, { ...two, signature }], null)).toBe(false);
    }
  });

  it("rejects malformed and low-order public keys as trust roots", () => {
    for (const publicKey of ["01".padEnd(64, "0"), "00".repeat(32), "ff".repeat(32)]) {
      const invalid = { publicKeys: [publicKey], threshold: 1 };
      expect(() => conductCheckpointDigest(checkpoint, invalid)).toThrow();
      expect(verifyConductCheckpoint(checkpoint, under(invalid), [{ publicKey, signature: "00".repeat(64) }], null)).toBe(false);
    }
    expect(() => conductCheckpointDigest(checkpoint, { publicKeys: [keys[0]!.publicKey, keys[0]!.publicKey], threshold: 2 })).toThrow();
    expect(() => conductCheckpointDigest(checkpoint, { publicKeys: [], threshold: 0 })).toThrow();
  });

  it("digests verifier keys by circuit name, in name order", () => {
    const KEYS = { st_ea: Uint8Array.of(1), st_pa: Uint8Array.of(2), st_pd4: Uint8Array.of(3) };
    const pinned = conductVerifierKeysDigest(KEYS);
    expect(pinned).toBe("949576239e865f2b2e97fc9d0ed3b149a998683be6767a19850157626b777be9");
    expect(conductVerifierKeysDigest({ st_pd4: KEYS.st_pd4, st_pa: KEYS.st_pa, st_ea: KEYS.st_ea })).toBe(pinned);
    expect(conductVerifierKeysDigest({ ...KEYS, st_pa: Uint8Array.of(9) })).not.toBe(pinned);
    expect(conductVerifierKeysDigest({ ...KEYS, st_extra: Uint8Array.of(4) })).not.toBe(pinned);
    expect(() => conductVerifierKeysDigest({ "": Uint8Array.of(1) })).toThrow();
    expect(() => conductVerifierKeysDigest({ st_pa: "02" as never })).toThrow();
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
      expect(verifyConductCheckpoint(changed, under(three), quorum(checkpoint), null), field).toBe(false);
    }
  });

  it("refuses a checkpoint above the genesis whose predecessor root, height or start state is not its predecessor's", () => {
    expect(() => conductCheckpointRoot({ ...second, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT })).toThrow(/genesis/);
    expect(verifyConductCheckpoint(second, under(three), quorum(second), null)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, under(three), quorum(checkpoint), second)).toBe(false);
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
      "another network": { ...second, network: "undeployed" },
    };
    for (const [label, variant] of Object.entries(broken)) {
      const signed = quorum(variant);
      expect(verifyConductCheckpoint(variant, under(three), signed, checkpoint), label).toBe(false);
      expect(verifyConductCheckpointChain([{ checkpoint, endorsements: quorum(checkpoint) }, { checkpoint: variant, endorsements: signed }], [{ network: "preprod", trust: three, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }]), label).toBe(false);
    }
  });

  it("exposes the continuity and the signer count verification is made of", () => {
    expect(conductCheckpointFollows(checkpoint, null)).toBe(true);
    expect(conductCheckpointFollows(second, checkpoint)).toBe(true);
    expect(conductCheckpointFollows(second, null)).toBe(false);
    expect(conductCheckpointFollows({ ...second, start: { ...checkpoint.end, spent: 0n } }, checkpoint)).toBe(false);
    expect(conductCheckpointFollows({ ...second, network: "mainnet" }, checkpoint)).toBe(false);
    expect(conductCursorsEqual(second.start, checkpoint.end)).toBe(true);
    expect(conductCursorsEqual(second.start, second.end)).toBe(false);
    expect([...conductCheckpointSigners(second, three, [signBy(2, three, second), signBy(0, three, second), signBy(1, three, second)])])
      .toEqual([keys[2]!.publicKey, keys[0]!.publicKey]);
    expect([...conductCheckpointSigners(second, three, [signBy(0, three, checkpoint), signBy(1, three, second)])]).toEqual([keys[1]!.publicKey]);
  });

  it("verifies a chain from the genesis and only where every link carries a quorum", () => {
    const links = [{ checkpoint, endorsements: quorum(checkpoint) }, { checkpoint: second, endorsements: quorum(second) }];
    expect(verifyConductCheckpointChain(links, [{ network: "preprod", trust: three, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }])).toBe(true);
    expect(verifyConductCheckpoint(second, under(three), quorum(second), checkpoint)).toBe(true);
    expect(verifyConductCheckpointChain(links.slice(0, 1), [{ network: "preprod", trust: three, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }])).toBe(true);
    expect(verifyConductCheckpointChain([], [{ network: "preprod", trust: three, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }])).toBe(false);
    expect(verifyConductCheckpointChain(links.slice(1), [{ network: "preprod", trust: three, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }])).toBe(false);
    expect(verifyConductCheckpointChain([links[0]!, { checkpoint: second, endorsements: quorum(second).slice(1) }], [{ network: "preprod", trust: three, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }])).toBe(false);
    expect(verifyConductCheckpointChain([{ checkpoint, endorsements: [signBy(0, three)] }, links[1]!], [{ network: "preprod", trust: three, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }])).toBe(false);
    expect(verifyConductCheckpointChain([links[1]!, links[0]!], [{ network: "preprod", trust: three, mandates: { [checkpoint.mandateCommitment]: keys[0]!.publicKey }, ended: {} }])).toBe(false);
  });
});

describe("conduct checkpoint policy and operator authorization", () => {
  it("digests a trust policy by threshold and sorted roster, and refuses one an endorsement digest would refuse", () => {
    expect(conductTrustDigest(trust)).toBe("29758bda80dcb0146ec9eaa5c9137825f5f050aa423d53ccb4ae436018d42ef0");
    expect(conductTrustDigest({ ...trust, publicKeys: [...trust.publicKeys].reverse() })).toBe(conductTrustDigest(trust));
    expect(conductTrustDigest(three)).not.toBe(conductTrustDigest(trust));
    expect(conductTrustDigest({ ...three, threshold: 3 })).not.toBe(conductTrustDigest(three));
    expect(() => conductTrustDigest({ ...three, threshold: 1 })).toThrow(/threshold/);
    expect(() => conductTrustDigest({ publicKeys: ["00".repeat(32)], threshold: 1 })).toThrow();
  });

  it("digests a checkpoint body over every field but the endorsements, under its own domain", () => {
    expect(Buffer.from(conductCheckpointBodyDigest(checkpoint)).toString("hex")).toBe("561532374cbfb23be0e27b813370c56f452b8a862e7add104d12c52697f693ed");
    for (const [field, changed] of rebindings(second)) {
      expect(Buffer.from(conductCheckpointBodyDigest(changed)).equals(Buffer.from(conductCheckpointBodyDigest(second))), field).toBe(false);
    }
    expect(Buffer.from(conductCheckpointBodyDigest(checkpoint)).equals(Buffer.from(conductCheckpointDigest(checkpoint, trust)))).toBe(false);
  });

  it("an operator authorizes one body per mandate and height, re-signs that body, and a signature verifies only for its key and body", async () => {
    const operatorKey = fromSeed(21);
    const claimed = new Map<string, string>();
    let signed = 0;
    const operator: ConductSigner = {
      publicKey: operatorKey.publicKey,
      claim: (position, digest) => {
        if (!claimed.has(position)) claimed.set(position, digest);
        return claimed.get(position)!;
      },
      sign: digest => { signed += 1; return new Uint8Array(sign(null, digest, operatorKey.privateKey)); },
    };
    const signature = await authorizeConductCheckpoint(operator, checkpoint);
    expect(conductOperatorSigned(checkpoint, operatorKey.publicKey, signature)).toBe(true);
    expect(await authorizeConductCheckpoint(operator, checkpoint)).toBe(signature);
    expect([...claimed]).toEqual([[`${checkpoint.mandateCommitment}:0`, Buffer.from(conductCheckpointBodyDigest(checkpoint)).toString("hex")]]);
    for (const other of [{ ...checkpoint, guardRunId: "run-2" }, { ...checkpoint, end: { ...checkpoint.end, spent: 4n } }]) {
      await expect(authorizeConductCheckpoint(operator, other)).rejects.toThrow(/already authorized another checkpoint/);
    }
    expect(signed).toBe(2);
    await expect(authorizeConductCheckpoint(operator, second)).resolves.toBeTypeOf("string");
    expect(conductOperatorSigned({ ...checkpoint, provider: "other" }, operatorKey.publicKey, signature)).toBe(false);
    expect(conductOperatorSigned(checkpoint, keys[0]!.publicKey, signature)).toBe(false);
    expect(conductOperatorSigned(checkpoint, operatorKey.publicKey, signature.toUpperCase())).toBe(false);
    expect(conductOperatorSigned(checkpoint, "00".repeat(32), signature)).toBe(false);
    expect(conductOperatorSigned(checkpoint, operatorKey.publicKey, undefined as never)).toBe(false);
    await expect(authorizeConductCheckpoint({ ...operator, claim: () => { throw new Error("disk full"); } }, second)).rejects.toThrow(/disk full/);
    await expect(authorizeConductCheckpoint({ ...operator, publicKey: keys[0]!.publicKey }, { ...second, height: 2n, predecessorRoot: "ab".repeat(32) })).rejects.toThrow(/signature/);
  });

  it("refuses an operator whose key is no curve point before recording any claim or signing", async () => {
    const claimed = new Map<string, string>();
    let signed = 0;
    const mixedOrder = ed25519.Point.fromHex(fromSeed(21).publicKey).add(ed25519.Point.fromHex(ORDER_8_POINT)).toHex();
    for (const publicKey of ["00".repeat(32), "ec" + "ff".repeat(30) + "7f", mixedOrder]) {
      const operator: ConductSigner = {
        publicKey,
        claim: (position, digest) => { claimed.set(position, digest); return digest; },
        sign: digest => { signed += 1; return new Uint8Array(sign(null, digest, fromSeed(21).privateKey)); },
      };
      await expect(authorizeConductCheckpoint(operator, checkpoint), publicKey).rejects.toThrow(TypeError);
    }
    expect([...claimed]).toEqual([]);
    expect(signed).toBe(0);
  });
});
