import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  conductCheckpointDigest, verifyConductCheckpoint,
  type ConductCheckpointV1, type ConductCheckpointTrust, type ConductCheckpointSignature,
} from "../src/index.js";

const fromSeed = (seed: number) => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8",
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { privateKey, publicKey };
};
const keys = [fromSeed(1), fromSeed(2), fromSeed(3)];
const trust: ConductCheckpointTrust = { publicKeys: keys.slice(0, 2).map(k => k.publicKey), threshold: 2 };
const checkpoint: ConductCheckpointV1 = {
  network: "preprod", contractAddress: "11".repeat(32), provider: "vm-test", guardRunId: "run-1",
  mandateCommitment: "22".repeat(32), genesisRoot: "33".repeat(32), checkpointRoot: "44".repeat(32),
  traceSequence: 2n, verifierKeysDigest: "55".repeat(32), measurementDigest: "66".repeat(32),
};
function signBy(keyIndex: number, policy = trust): ConductCheckpointSignature {
  const { publicKey, privateKey } = keys[keyIndex]!;
  return { publicKey, signature: sign(null, conductCheckpointDigest(checkpoint, policy), privateKey).toString("hex") };
}

describe("conduct checkpoint endorsement", () => {
  it("accepts an exact 2-of-2 checkpoint with an order-independent roster", () => {
    const endorsements = [signBy(1), signBy(0)];
    const reordered = { ...trust, publicKeys: [...trust.publicKeys].reverse() };
    expect(verifyConductCheckpoint(checkpoint, reordered, endorsements)).toBe(true);
    expect(conductCheckpointDigest(checkpoint, trust)).toEqual(conductCheckpointDigest(checkpoint, reordered));
  });

  it("matches the canonical digest fixture and accepts two members of a three-key roster", () => {
    expect(Buffer.from(conductCheckpointDigest(checkpoint, trust)).toString("hex"))
      .toBe("abcd8a23a87f213db1ce854d9e826b3ae5360ceb16fde82a9b4cd5116b5efeeb");
    expect(signBy(0).signature)
      .toBe("c50df5954d9d29b367477e6458347d1cb12c2221e9bf62738aacd56eec7bfdda5775be5191b514b6ded99f0f6364559e444399b5ced90a29cf147c9c0b2fbc02");
    const three = { publicKeys: keys.map(key => key.publicKey), threshold: 2 };
    expect(verifyConductCheckpoint(checkpoint, three, [signBy(2, three), signBy(1, three)])).toBe(true);
  });

  it("refuses insufficient, duplicate, outside-roster and forged endorsements", () => {
    const [one, two] = [signBy(0), signBy(1)];
    expect(verifyConductCheckpoint(checkpoint, trust, [one])).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, one])).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, signBy(2)])).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, { ...two, signature: one.signature }])).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, { ...two, publicKey: two.publicKey.toUpperCase() }])).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, { ...two, signature: two.signature.toUpperCase() }])).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, trust, [one, null as never, "x" as never])).toBe(false);
  });

  it("counts distinct valid roster signatures, so no extra entry vetoes a quorum", () => {
    const three = { publicKeys: keys.map(key => key.publicKey), threshold: 2 };
    const [one, two] = [signBy(0, three), signBy(1, three)];
    const elsewhere = { ...checkpoint, checkpointRoot: "77".repeat(32) };
    const thirdElsewhere = { publicKey: keys[2]!.publicKey, signature: sign(null, conductCheckpointDigest(elsewhere, three), keys[2]!.privateKey).toString("hex") };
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
      expect(verifyConductCheckpoint(checkpoint, three, [one, two, extra as ConductCheckpointSignature]), `${label} after`).toBe(true);
      expect(verifyConductCheckpoint(checkpoint, three, [extra as ConductCheckpointSignature, one, two]), `${label} before`).toBe(true);
    }
    expect(verifyConductCheckpoint(checkpoint, three, [one, two, signBy(2, three), signBy(2, three), one])).toBe(true);
    expect(verifyConductCheckpoint(checkpoint, three, [thirdElsewhere, one, one, { ...two, signature: one.signature }])).toBe(false);
  });

  it("refuses rebindings of every context field and trust policy", () => {
    const endorsements = [signBy(0), signBy(1)];
    for (const [field, value] of Object.entries(checkpoint)) {
      const changed = typeof value === "bigint" ? value + 1n : /^[0-9a-f]{64}$/.test(value) ? "00".repeat(32) : value + "-different";
      expect(verifyConductCheckpoint({ ...checkpoint, [field]: changed }, trust, endorsements), field).toBe(false);
    }
    expect(verifyConductCheckpoint(checkpoint, { ...trust, threshold: 1 }, endorsements)).toBe(false);
    expect(verifyConductCheckpoint(checkpoint, { ...trust, publicKeys: keys.map(k => k.publicKey) }, endorsements)).toBe(false);
  });

  it("rejects a low-order signature point and an out-of-range scalar", () => {
    const first = signBy(0);
    const second = signBy(1);
    for (const signature of ["01".padEnd(64, "0") + second.signature.slice(64), second.signature.slice(0, 64) + "ff".repeat(32)]) {
      expect(verifyConductCheckpoint(checkpoint, trust, [first, { ...second, signature }])).toBe(false);
    }
  });

  it("rejects malformed and low-order public keys as trust roots", () => {
    for (const publicKey of ["01".padEnd(64, "0"), "00".repeat(32), "ff".repeat(32)]) {
      const invalid = { publicKeys: [publicKey], threshold: 1 };
      expect(() => conductCheckpointDigest(checkpoint, invalid)).toThrow();
      expect(verifyConductCheckpoint(checkpoint, invalid, [{ publicKey, signature: "00".repeat(64) }])).toBe(false);
    }
    expect(() => conductCheckpointDigest(checkpoint, { publicKeys: [keys[0]!.publicKey, keys[0]!.publicKey], threshold: 2 })).toThrow();
    expect(() => conductCheckpointDigest(checkpoint, { publicKeys: [], threshold: 0 })).toThrow();
  });
});
