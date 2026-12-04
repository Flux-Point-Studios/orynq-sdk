import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { allowlistLeaf, buildAllowlistRoot } from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { allowlistPath, classify, classifyV2, eventSegments, renderV2, stepClassV2, stepOpeningV2 } from "../../scripts/conduct/template.mjs";
import { sha256 } from "./openings.js";
import { initialState, runStep2, STEP2_FIELDS } from "./steps2.js";

// The known answers come from packages/conduct/tests/fixtures/guard-v2-vectors.py: Python hashlib and json alone, not
// the code under test.
interface Vector {
  readonly name: string; readonly action: Record<string, string>; readonly seq: string; readonly enforcedAt: string; readonly reason?: string;
  readonly actionDigest: string; readonly canonical: string; readonly preimageBytes: number; readonly eventHash: string; readonly rollAfter: string;
}
const VECTORS: { genesis: string; mandateCommitment: string; cases: Vector[] } =
  JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../conduct/tests/fixtures/guard-v2-vectors.json"), "utf8"));
const byName = (name: string) => VECTORS.cases.find(c => c.name === name)!;
const eventOf = (v: Vector) => JSON.parse(v.canonical) as unknown;

// The v2 kind each vector renders in, and the step class that proves it; a denial 7 has none.
const KINDS: readonly (readonly [string, string, string | undefined])[] = [
  ["payment action", "payment-action", "st2_pa"],
  ["payment denial", "payment-denial-4", "st2_pd4"],
  ["egress action", "egress-action", "st2_ea"],
  ["egress denial", "egress-denial-7", undefined],
  ["uint64 maxima and long identifiers", "payment-action", "st2_pa"],
  ["smallest values", "payment-action", "st2_pa"],
];

describe("T-B03 v2: the guard-event-v2 template renders the Python known answers byte for byte", () => {
  it("covers every vector", () => {
    expect(KINDS.map(([name]) => name)).toEqual(VECTORS.cases.map(c => c.name));
  });

  it.each(KINDS)("%s: classifies as %s, renders the canonical preimage, and hashes to the known event hash and rolling step", (name, kind, circuit) => {
    const v = byName(name);
    const classified = classifyV2(eventOf(v));
    expect(classified.kind).toBe(kind);
    expect(classified.lengths).toEqual({ traceSeq: 1, vis: 7 });
    const preimage = renderV2(classified);
    expect(preimage).toBe(`poi-trace:event:v1|${v.canonical}`);
    expect(Buffer.byteLength(preimage)).toBe(v.preimageBytes);
    const eventHash = Buffer.from(sha256(preimage)).toString("hex");
    expect(eventHash).toBe(v.eventHash);
    expect(Buffer.from(sha256("poi-trace:roll:v1|", VECTORS.genesis, "|", eventHash)).toString("hex")).toBe(v.rollAfter);
    if (circuit === undefined) expect(() => stepClassV2(classified)).toThrow("NON_MEMBERSHIP_UNPROVABLE: non-membership not provable");
    else expect(stepClassV2(classified)).toBe(circuit);
  });

  it("a payment action is a 779-byte preimage at a one-digit trace sequence and visibility private", () => {
    expect(byName("payment action").preimageBytes).toBe(779);
    expect(renderV2(classifyV2(eventOf(byName("smallest values"))))).toHaveLength(779);
  });
});

describe("classifyV2 holds a v2 event to the v2 classes", () => {
  const event = () => eventOf(byName("payment action")) as { eventType: string; data: Record<string, unknown> & { action: Record<string, string> } };
  const edited = (edit: (e: ReturnType<typeof event>) => void) => {
    const e = event();
    edit(e);
    return e;
  };

  it("refuses a v2 event as v1, and a v1-typed event as v2", () => {
    expect(() => classify(event())).toThrow("UNKNOWN_SHAPE: not a process-trace guard event");
    expect(() => classifyV2(edited(e => { e.eventType = "orynq.conduct.guard.v1"; }))).toThrow("UNKNOWN_SHAPE: not a process-trace guard event");
  });

  it.each([
    ["a 19-digit amount", (e: ReturnType<typeof event>) => { e.data.action.amount = "0".repeat(18) + "6"; }],
    ["an amount of 2^64", (e: ReturnType<typeof event>) => { e.data.action.amount = "18446744073709551616"; }],
    ["an amount of 0", (e: ReturnType<typeof event>) => { e.data.action.amount = "0".repeat(20); }],
    ["an unpadded guard sequence", (e: ReturnType<typeof event>) => { e.data.seq = "0"; }],
    ["an uppercase asset digest", (e: ReturnType<typeof event>) => { e.data.action.asset = e.data.action.asset!.toUpperCase(); }],
    ["a counterparty in the clear", (e: ReturnType<typeof event>) => { e.data.action.counterparty = "supplier"; }],
  ])("refuses %s as outside the class", (_label, edit) => {
    expect(() => classifyV2(edited(edit))).toThrow("OUT_OF_CLASS");
  });
});

// The step circuit's own rolling step over the vectors' bytes, under atoms that make each one's recorded decision hold:
// the circuit discloses the rolling root Python computed from the same preimage.
describe("T-B03 v2: the step circuits disclose the Python rolling root over the known-answer events", () => {
  const atomsFor = (v: Vector, cap: bigint) => {
    const party = v.action.kind === "payment" ? v.action.counterparty! : v.action.destination!;
    const root = buildAllowlistRoot([party]);
    return {
      atoms: {
        notBefore: 0n, notAfter: (1n << 64n) - 1n, assetDigest: new Uint8Array(Buffer.from(JSON.parse(v.canonical).data.action.asset ?? "00".repeat(32), "hex")),
        capAmount: cap, windowSeconds: 3600n, egressMode: 1n, counterpartyRoot: root, egressRoot: root,
      },
      path: allowlistPath([party], party, 2).path,
      leaf: allowlistLeaf(party),
    };
  };
  const CASES: readonly (readonly [string, bigint, bigint])[] = [
    // name, cap, spend already in the window
    ["payment action", 10n, 0n], ["payment denial", 10n, 0n], ["egress action", 0n, 0n], ["smallest values", 1n, 0n],
  ];

  it.each(CASES)("%s", async (name, cap, spent) => {
    const v = byName(name);
    const classified = classifyV2(eventOf(v));
    const circuit = stepClassV2(classified);
    const { atoms, path } = atomsFor(v, cap);
    const ts = BigInt(v.action.timestamp!);
    const state = { ...initialState(), windowIndex: ts / 3600n, spent };
    const { witnesses, statement } = stepOpeningV2(circuit, eventSegments(classified), VECTORS.genesis, {
      atoms, path, state, commitment: new Uint8Array(Buffer.from(VECTORS.mandateCommitment, "hex")),
    });
    const disclosed = await runStep2({ circuit, witnesses, statement }) as Record<string, Uint8Array | bigint>;
    expect(Object.keys(disclosed)).toEqual([...STEP2_FIELDS]);
    expect(Buffer.from(disclosed.rollAfter as Uint8Array).toString("hex")).toBe(v.rollAfter);
    expect(Buffer.from(disclosed.prevRollHex as Uint8Array).toString("latin1")).toBe(VECTORS.genesis);
    expect(disclosed.dataSeq).toBe(BigInt(v.seq));
  });
});
