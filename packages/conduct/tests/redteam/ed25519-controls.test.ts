import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  authorizeConductCheckpoint, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointBodyDigest, conductCheckpointDigest, conductCheckpointSigners,
  conductOperatorSigned, snapshotConductTrust, verifyConductCheckpoint,
  type ConductCheckpointSignature, type ConductCheckpointTrust, type ConductCheckpointV1, type ConductSigner, type ConductTrustSchedule,
} from "../../src/index.js";

// Strict Ed25519 controls: the 8-torsion subgroup, non-canonical encodings and out-of-range scalars, as roster keys,
// operator keys and signature R. Each refused case carries a control showing that a verifier without the prime-order
// checks (noble's cofactored verification, ZIP-215 decoding where the case needs it) accepts the same bytes.
const { Point } = ed25519;
const ELL = Point.Fn.ORDER;
const FIELD = 2n ** 255n - 19n;
const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const encode = (value: bigint) => {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out;
};
const decodeLe = (bytes: Uint8Array) => BigInt(`0x${hexOf(Uint8Array.from(bytes).reverse())}`);

// The eight points of order dividing 8, by order.
const TORSION: readonly (readonly [string, string])[] = [
  ["identity", "0100000000000000000000000000000000000000000000000000000000000000"],
  ["order 2", "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"],
  ["order 4, x even", "0000000000000000000000000000000000000000000000000000000000000000"],
  ["order 4, x odd", "0000000000000000000000000000000000000000000000000000000000000080"],
  ["order 8 (a)", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"],
  ["order 8 (b)", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa"],
  ["order 8 (c)", "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"],
  ["order 8 (d)", "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85"],
];

// Every 32-byte string a ZIP-215 decoder reads as a point that a strict one refuses: y + p for each y below 19 (either
// sign bit), and the sign bit set on a point whose x is 0. Each is labelled with the canonical encoding of its point.
const NON_CANONICAL: readonly (readonly [string, string])[] = [...Array.from({ length: 19 }, (_, y) => FIELD + BigInt(y)), 1n, FIELD - 1n]
  .flatMap(y => [y, y | (1n << 255n)])
  .flatMap(value => {
    const bytes = encode(value);
    try {
      const canonical = Point.fromBytes(bytes, true).toHex();
      return canonical === hexOf(bytes) ? [] : [[hexOf(bytes), canonical] as const];
    } catch (error) {
      if (error instanceof Error) return [];
      throw error;
    }
  });

const keyOf = (seed: number) => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { privateKey, publicKey, scalar: ed25519.utils.getExtendedPublicKey(Buffer.alloc(32, seed)).scalar };
};
const [K0, K1, OP] = [keyOf(1), keyOf(2), keyOf(21)];
const checkpoint: ConductCheckpointV1 = {
  network: "preprod", contractAddress: "11".repeat(32), provider: "vm-test", guardRunId: "run-1",
  mandateCommitment: "22".repeat(32), height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR,
  end: { traceRoot: "44".repeat(32), nextGuardSequence: 1n, nextTraceSequence: 4n, windowIndex: 0n, spent: 5n, lastTimestamp: 2n, lastGuardClock: 2n },
  verifierKeysDigest: "55".repeat(32), measurementDigest: "66".repeat(32),
};
const solo: ConductCheckpointTrust = { publicKeys: [K0.publicKey], threshold: 1 };
const under = (trust: ConductCheckpointTrust): ConductTrustSchedule => [{ network: "preprod", trust, mandates: { [checkpoint.mandateCommitment]: OP.publicKey }, ended: {} }];

// A signature by `scalar` over `message` with nonce point R = [r]B + T, spelled as `rBytes` names it (R itself when that
// is undefined), for the public key spelled `keyBytes`. The challenge hashes the canonical encodings of R and the key,
// as a decoder that accepts non-canonical bytes would recompute it, so the signature satisfies the cofactored equation
// [8][S]B = [8]R + [8][k]A for every torsion component T of R or of the key.
function signWith(scalar: bigint, keyBytes: string, message: Uint8Array, r: bigint, torsion: string, rBytes?: string): string {
  const t = Point.fromHex(torsion);
  const R = r === 0n ? t : Point.BASE.multiply(r).add(t);
  const key = Point.fromBytes(Buffer.from(keyBytes, "hex"), true);
  const k = decodeLe(createHash("sha512").update(R.toBytes()).update(key.toBytes()).update(message).digest()) % ELL;
  return (rBytes ?? R.toHex()) + hexOf(encode((r + k * scalar) % ELL));
}
const KEYLESS_FORGERY = TORSION[0]![1] + "00".repeat(32);
const mixed = (publicKey: string, torsion: string) => Point.fromHex(publicKey).add(Point.fromHex(torsion)).toHex();
const digest = conductCheckpointDigest(checkpoint, solo);
const body = conductCheckpointBodyDigest(checkpoint);
const lax = (signature: string, message: Uint8Array, publicKey: string) => ed25519.verify(signature, message, publicKey, { zip215: true });
const strictNoble = (signature: string, message: Uint8Array, publicKey: string) => ed25519.verify(signature, message, publicKey, { zip215: false });

// An operator signer for `publicKey` that records every claim and signature it is asked for.
function operatorFor(publicKey: string) {
  const record = { claims: 0, signed: 0 };
  const operator: ConductSigner = {
    publicKey,
    claim: (_position, recorded) => { record.claims += 1; return recorded; },
    sign: () => { record.signed += 1; return Buffer.from(KEYLESS_FORGERY, "hex"); },
  };
  return { operator, record };
}

async function refusedAsKey(publicKey: string, signature: string, label: string): Promise<void> {
  expect(() => snapshotConductTrust({ publicKeys: [publicKey], threshold: 1 }), label).toThrow(TypeError);
  expect(() => snapshotConductTrust({ publicKeys: [K0.publicKey, K1.publicKey, publicKey], threshold: 2 }), label).toThrow(TypeError);
  const entry = [{ publicKey, signature }];
  expect(verifyConductCheckpoint(checkpoint, under({ publicKeys: [publicKey], threshold: 1 }), entry, null), label).toBe(false);
  expect(conductOperatorSigned(checkpoint, publicKey, signature), label).toBe(false);
  const { operator, record } = operatorFor(publicKey);
  await expect(authorizeConductCheckpoint(operator, checkpoint), label).rejects.toThrow(TypeError);
  expect(record, label).toEqual({ claims: 0, signed: 0 });
}

function refusedAsSignature(signature: string, label: string): void {
  const entry: ConductCheckpointSignature[] = [{ publicKey: K0.publicKey, signature }];
  expect(verifyConductCheckpoint(checkpoint, under(solo), entry, null), label).toBe(false);
  expect(conductCheckpointSigners(checkpoint, solo, entry).size, label).toBe(0);
}

describe("strict Ed25519: torsion points, non-canonical encodings and scalars", () => {
  it("the table is the whole 8-torsion subgroup, and the non-canonical list covers every torsion point that has such a spelling", () => {
    const points = TORSION.map(([, encoded]) => Point.fromHex(encoded));
    expect(new Set(TORSION.map(([, encoded]) => encoded)).size).toBe(8);
    for (const point of points) expect(point.multiplyUnsafe(8n).is0()).toBe(true);
    for (const a of points) for (const b of points) expect(TORSION.map(([, encoded]) => encoded)).toContain(a.add(b).toHex());
    expect(points.map(point => [1n, 2n, 4n, 8n].find(order => point.multiplyUnsafe(order).is0()))).toEqual([1n, 2n, 4n, 4n, 8n, 8n, 8n, 8n]);
    const torsionSpelled = new Set(NON_CANONICAL.map(([, canonical]) => canonical).filter(canonical => TORSION.some(([, encoded]) => encoded === canonical)));
    expect([...torsionSpelled].sort()).toEqual([TORSION[0]![1], TORSION[1]![1], TORSION[2]![1], TORSION[3]![1]].sort());
    // Every non-canonical spelling names a point outside the prime-order subgroup, so the prime-order check refuses it
    // even where a decoder would read it.
    expect(NON_CANONICAL.length).toBeGreaterThan(20);
    for (const [, canonical] of NON_CANONICAL) expect(Point.fromHex(canonical).isTorsionFree() && !Point.fromHex(canonical).isSmallOrder()).toBe(false);
  });

  it("refuses the keyless forgery (identity key, identity R, S = 0) that a ZIP-215 verifier accepts for every message", async () => {
    const identity = TORSION[0]![1];
    expect(lax(KEYLESS_FORGERY, digest, identity)).toBe(true);
    expect(lax(KEYLESS_FORGERY, body, identity)).toBe(true);
    await refusedAsKey(identity, KEYLESS_FORGERY, "identity");
    const two: ConductCheckpointTrust = { publicKeys: [K0.publicKey, K1.publicKey], threshold: 2 };
    const one = { publicKey: K0.publicKey, signature: sign(null, conductCheckpointDigest(checkpoint, two), K0.privateKey).toString("hex") };
    expect(verifyConductCheckpoint(checkpoint, under(two), [one, { publicKey: identity, signature: KEYLESS_FORGERY }], null)).toBe(false);
    refusedAsSignature(KEYLESS_FORGERY, "keyless forgery under a real key");
  });

  it.each(TORSION)("refuses the %s point as a roster key and an operator key, though S = 0 forges under it", async (name, encoded) => {
    expect(lax(KEYLESS_FORGERY, digest, encoded), name).toBe(true);
    await refusedAsKey(encoded, KEYLESS_FORGERY, name);
  });

  it.each(NON_CANONICAL)("refuses the non-canonical spelling %s (of %s) as a roster key and an operator key", async (spelled, canonical) => {
    expect(Point.fromBytes(Buffer.from(spelled, "hex"), true).toHex()).toBe(canonical);
    await refusedAsKey(spelled, KEYLESS_FORGERY, spelled);
  });

  it.each(TORSION.slice(1))("refuses a key with the %s point as a component, under which a cofactored verifier accepts its owner's signatures", async (name, torsion) => {
    const key = mixed(K0.publicKey, torsion);
    const forBody = signWith(K0.scalar, key, body, 7n, TORSION[0]![1]);
    expect(strictNoble(forBody, body, key), name).toBe(true);
    await refusedAsKey(key, forBody, name);
  });

  it.each(TORSION)("refuses a signature whose R is the %s point or carries it as a component", (name, torsion) => {
    for (const r of [0n, 7n]) {
      const signature = signWith(K0.scalar, K0.publicKey, digest, r, torsion);
      expect(strictNoble(signature, digest, K0.publicKey), `${name}, r = ${r}`).toBe(true);
      if (r === 7n && name === "identity") {
        expect(verifyConductCheckpoint(checkpoint, under(solo), [{ publicKey: K0.publicKey, signature }], null)).toBe(true);
        continue;
      }
      refusedAsSignature(signature, `${name}, r = ${r}`);
      const operatorSignature = signWith(K0.scalar, K0.publicKey, body, r, torsion);
      expect(conductOperatorSigned(checkpoint, K0.publicKey, operatorSignature), `${name}, r = ${r}`).toBe(false);
    }
  });

  it.each(NON_CANONICAL)("refuses a signature whose R is spelled %s (of %s)", (spelled, canonical) => {
    const signature = signWith(K0.scalar, K0.publicKey, digest, 0n, canonical, spelled);
    expect(lax(signature, digest, K0.publicKey)).toBe(Point.fromHex(canonical).isSmallOrder());
    refusedAsSignature(signature, spelled);
  });

  it("refuses S = l and S + l, the malleated twin of a valid signature", () => {
    const valid = sign(null, digest, K0.privateKey).toString("hex");
    expect(verifyConductCheckpoint(checkpoint, under(solo), [{ publicKey: K0.publicKey, signature: valid }], null)).toBe(true);
    const s = decodeLe(Buffer.from(valid.slice(64), "hex"));
    for (const scalar of [s + ELL, ELL]) refusedAsSignature(valid.slice(0, 64) + hexOf(encode(scalar)), `S = ${scalar}`);
  });
});
