import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAllowlistRoot, buildAllowlistRootV2, bytesToHex, checkMandateV2Lists, decodeMandate, hexToBytes, issueMandateV2, MANDATE_ATOMS_V2_DOMAIN,
  MANDATE_V2_COMMITMENT_DOMAIN, mandateAtomsCommitment, mandateAtomsCommitmentV2, mandateCommitment, mandateCommitmentV2, mandateCommitmentV2Hex,
  validateMandateV2, type MandateV1, type MandateV2,
} from "../src/index.js";

// The known answers come from fixtures/mandate-v2-vectors.py: Python hashlib and json alone, not the code under test.
interface Case {
  readonly name: string; readonly cborHex: string; readonly counterparties: string[]; readonly egress: string[];
  readonly counterpartyAllowlistRootV2: string; readonly egressAllowlistRootV2: string; readonly commitmentV2Hex: string; readonly atomsV2Hex: string;
}
const VECTORS: { commitmentDomain: string; atomsDomain: string; cases: Case[] } = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/mandate-v2-vectors.json"), "utf8"));
const v2Of = (c: Case): MandateV2 => ({
  ...decodeMandate(hexToBytes(c.cborHex)), counterpartyAllowlistRootV2: hexToBytes(c.counterpartyAllowlistRootV2), egressAllowlistRootV2: hexToBytes(c.egressAllowlistRootV2),
});
const flipped = (bytes: Uint8Array, at: number) => Uint8Array.from(bytes, (b, i) => (i === at ? b ^ 1 : b));

// A mandate whose v1 roots are those of its lists, so it can be issued as v2.
const lists = { counterparties: ["acme", "beta", "cafe"], egress: ["api1", "api2"] };
const base: MandateV1 = {
  ...decodeMandate(hexToBytes(VECTORS.cases[0]!.cborHex)),
  counterpartyAllowlistRoot: buildAllowlistRoot(lists.counterparties),
  egressPolicy: { mode: 1n, allowlistRoot: buildAllowlistRoot(lists.egress) },
};

describe("mandate v2 matches the Python known answers", () => {
  it("names its own commitment domain, apart from v1's", () => {
    expect(MANDATE_V2_COMMITMENT_DOMAIN).toBe(VECTORS.commitmentDomain);
    expect(MANDATE_V2_COMMITMENT_DOMAIN).toBe("orynq:conduct:mandate:v2|");
  });

  it.each(VECTORS.cases)("$name: the v2 roots of its lists and its v2 commitment", c => {
    expect(bytesToHex(buildAllowlistRootV2(c.counterparties))).toBe(c.counterpartyAllowlistRootV2);
    expect(bytesToHex(buildAllowlistRootV2(c.egress))).toBe(c.egressAllowlistRootV2);
    expect(mandateCommitmentV2Hex(v2Of(c))).toBe(c.commitmentV2Hex);
    expect(bytesToHex(mandateCommitmentV2(v2Of(c)))).not.toBe(bytesToHex(mandateCommitment(hexToBytes(c.cborHex))));
  });

  it.each(VECTORS.cases)("$name: an honest mandate, whose v1 roots are its lists' and whose v2 roots the lists give", c => {
    expect(() => checkMandateV2Lists(v2Of(c), { counterparties: c.counterparties, ...(c.egress.length === 0 ? {} : { egress: c.egress }) })).not.toThrow();
  });

  it.each(VECTORS.cases)("$name: K2, the v2 atoms commitment, over C and the atoms with the v2 asset digest and the v2 roots", c => {
    expect(MANDATE_ATOMS_V2_DOMAIN).toBe(VECTORS.atomsDomain);
    expect(bytesToHex(mandateAtomsCommitmentV2(v2Of(c)))).toBe(c.atomsV2Hex);
    expect(bytesToHex(mandateAtomsCommitmentV2(v2Of(c)))).not.toBe(bytesToHex(mandateAtomsCommitment(v2Of(c))));
  });
});

describe("K2 is a function of the v2 mandate's own bytes", () => {
  const m = issueMandateV2(base, lists);
  const pad32 = (text: string) => Buffer.concat([Buffer.from(text), Buffer.alloc(32 - text.length)]);
  const u64le = (value: bigint) => {
    const out = Buffer.alloc(8);
    out.writeBigUInt64LE(value);
    return out;
  };
  // K2 with the asset hashed as v1 hashes it, with no domain and no CBOR head.
  const withV1AssetTag = createHash("sha256").update(Buffer.concat([
    pad32("orynq:conduct:mandate-atoms:v2"), mandateCommitment(m), u64le(m.validityWindow.notBefore), u64le(m.validityWindow.notAfter),
    createHash("sha256").update(m.spendCap.asset).digest(), u64le(m.spendCap.amount), u64le(m.spendCap.windowSeconds), Buffer.of(Number(m.egressPolicy.mode)),
    m.counterpartyAllowlistRootV2, m.egressAllowlistRootV2,
  ])).digest("hex");

  it("commits the domain-separated v2 asset digest, never the v1 asset tag", () => {
    expect(bytesToHex(mandateAtomsCommitmentV2(m))).not.toBe(withV1AssetTag);
  });

  it("moves with either v2 root, which C does not cover", () => {
    const moved = { ...m, counterpartyAllowlistRootV2: flipped(m.counterpartyAllowlistRootV2, 0) };
    expect(mandateCommitment(moved)).toEqual(mandateCommitment(m));
    expect(mandateAtomsCommitmentV2(moved)).not.toEqual(mandateAtomsCommitmentV2(m));
    expect(mandateCommitmentV2(moved)).not.toEqual(mandateCommitmentV2(m));
  });

  it("refuses a v2 mandate outside the schema", () => {
    expect(() => mandateAtomsCommitmentV2({ ...m, counterpartyAllowlistRootV2: new Uint8Array(31) })).toThrow("SCHEMA_BAD_ROOT");
  });
});

describe("the v2 commitment covers the v2 roots", () => {
  it.each(VECTORS.cases)("$name: a byte of either v2 root moved moves the commitment", c => {
    const m = v2Of(c);
    const honest = mandateCommitmentV2Hex(m);
    for (const at of [0, 31]) {
      expect(mandateCommitmentV2Hex({ ...m, counterpartyAllowlistRootV2: flipped(m.counterpartyAllowlistRootV2, at) })).not.toBe(honest);
      if (m.egressPolicy.mode === 1n) expect(mandateCommitmentV2Hex({ ...m, egressAllowlistRootV2: flipped(m.egressAllowlistRootV2, at) })).not.toBe(honest);
    }
  });

  it("leaves the v1 commitment and bytes of the mandate it extends unchanged", () => {
    const m = issueMandateV2(base, lists);
    expect(mandateCommitment(m)).toEqual(mandateCommitment(base));
  });
});

describe("issuing a v2 mandate", () => {
  it("computes the v2 roots from the lists whose v1 roots the mandate holds", () => {
    const m = issueMandateV2(base, lists);
    expect(m.counterpartyAllowlistRootV2).toEqual(buildAllowlistRootV2(lists.counterparties));
    expect(m.egressAllowlistRootV2).toEqual(buildAllowlistRootV2(lists.egress));
    expect(() => checkMandateV2Lists(m, lists)).not.toThrow();
  });

  it("gives deny-all egress the zero v2 root, and refuses an egress list under it", () => {
    const denyAll: MandateV1 = { ...base, egressPolicy: { mode: 0n, allowlistRoot: new Uint8Array(32) } };
    expect(issueMandateV2(denyAll, { counterparties: lists.counterparties }).egressAllowlistRootV2).toEqual(new Uint8Array(32));
    expect(() => issueMandateV2(denyAll, lists)).toThrow("SCHEMA_BAD_ROOT");
  });

  it.each([
    ["a counterparty list with one more member", { ...lists, counterparties: [...lists.counterparties, "evil"] }],
    ["a counterparty list with one fewer member", { ...lists, counterparties: lists.counterparties.slice(1) }],
    ["an egress list with one more member", { ...lists, egress: [...lists.egress, "evil"] }],
    ["no egress list in allowlist mode", { counterparties: lists.counterparties }],
  ])("refuses %s, whose v1 root is not the mandate's", (_label, other) => {
    expect(() => issueMandateV2(base, other)).toThrow("SCHEMA_BAD_ROOT");
  });

  it.each([
    ["one more counterparty", { ...lists, counterparties: [...lists.counterparties, "evil"] }],
    ["one more egress destination", { ...lists, egress: [...lists.egress, "evil"] }],
  ])("checkMandateV2Lists refuses lists with %s, whose v2 roots are not the mandate's", (_label, other) => {
    expect(() => checkMandateV2Lists(issueMandateV2(base, lists), other)).toThrow("SCHEMA_BAD_ROOT");
  });

  it("checkMandateV2Lists refuses a mandate whose v2 root is not its v1 lists'", () => {
    const m = issueMandateV2(base, lists);
    expect(() => checkMandateV2Lists({ ...m, counterpartyAllowlistRootV2: buildAllowlistRootV2([...lists.counterparties, "evil"]) }, lists)).toThrow("SCHEMA_BAD_ROOT");
  });
});

describe("validating a v2 mandate", () => {
  const m = issueMandateV2(base, lists);
  it.each([
    ["a v2 root of 31 bytes", { ...m, counterpartyAllowlistRootV2: new Uint8Array(31) }],
    ["a non-zero egress v2 root under deny-all", { ...m, egressPolicy: { mode: 0n, allowlistRoot: new Uint8Array(32) } }],
    ["a zero counterparty v2 root beside a non-zero v1 root", { ...m, counterpartyAllowlistRootV2: new Uint8Array(32) }],
    ["a non-zero counterparty v2 root beside a zero v1 root", { ...m, counterpartyAllowlistRoot: new Uint8Array(32) }],
  ])("refuses %s", (_label, bad) => {
    expect(() => validateMandateV2(bad as MandateV2)).toThrow("SCHEMA_BAD_ROOT");
    expect(() => mandateCommitmentV2(bad as MandateV2)).toThrow("SCHEMA_BAD_ROOT");
  });
});
