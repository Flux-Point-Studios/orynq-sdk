import { createHash } from "node:crypto";
import { assetDigestHex, MandateGuard, MemoryGuardLog, type PaymentAction } from "@fluxpointstudios/orynq-sdk-conduct";
import { updateRollingHash } from "@fluxpointstudios/orynq-sdk-process-trace";
import { describe, expect, it } from "vitest";
import { allowlistRootV2 } from "../../scripts/conduct/template.mjs";
import { MAX_U64 } from "./cases.js";
import { fieldVariants, latin1 } from "./openings.js";
import { chain, type RollStatement } from "./statement-checker.js";
import { atomsV2Of, type MandateAtoms, type StepOpeningV2, type StepStateV2, type StepWitness, type StepWorld } from "../../src/conduct/step-opening.js";
import { acceptedMutations, refusedByAssert, STEP_FIXTURE, stepMutations, stepOutcome, worldOf, type FixtureCase } from "./steps.js";
import {
  advancedState, atomsReference, checkStep2, initialState, maxSequenceStep, maxWorld, openingOf, rederivedStep2, runCaseV2, runStep2, SALT,
  stateReference, STEP2_CLASSES, STEP2_FIELDS, STEPS2_UNIT, traceWorldV2, v2World, withClaim2, type TracedStepV2,
} from "./steps2.js";

const CASES = STEP_FIXTURE.cases;
const traced = new Map(await Promise.all(CASES.map(async c => [c.name, await runCaseV2(c)] as const)));
const UNPROVABLE = [5, 7];
const outcome = (o: Pick<StepOpeningV2, "circuit" | "witnesses" | "statement">) => stepOutcome(o, STEPS2_UNIT);

/** The statement a v2 step of `world` must disclose, computed by the product's own functions and the harness's state model. */
async function productStatement(step: TracedStepV2, world: StepWorld): Promise<Record<string, Uint8Array | bigint>> {
  const roll = await updateRollingHash({ currentHash: step.rollBefore, itemCount: 0 }, step.event.hash!);
  expect(roll.currentHash).toBe(step.rollAfter);
  return {
    prevRollHex: latin1(step.rollBefore), rollAfter: new Uint8Array(Buffer.from(roll.currentHash, "hex")), atoms: atomsReference(v2World(world).mandate),
    verdict: BigInt(step.verdict), dataSeq: step.guardEvent.seq, traceSeq: BigInt(step.event.seq),
    stateIn: stateReference(step.state), stateOut: stateReference(advancedState(step.state, step, world)),
  };
}

describe("T-C03 v2: every step of the guard sequences, as v2 events in a dedicated trace, opens in its class with the decision the guard recorded", () => {
  it("the sequences meet every verdict code, every v2 step class and a second step in a spend window", () => {
    const steps = CASES.flatMap(c => traced.get(c.name)!.map(step => ({ c, step })));
    expect([...new Set(steps.map(({ step }) => step.verdict))].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    const classes = steps.filter(({ step }) => !UNPROVABLE.includes(step.verdict)).map(({ c, step }) => openingOf(step, worldOf(c)).circuit);
    expect([...new Set(classes)].sort()).toEqual(Object.keys(STEP2_CLASSES).sort());
    expect(steps.some(({ step }) => step.state.spent > 0n && step.action.timestamp / 4n === step.state.windowIndex)).toBe(true);
  });

  it.each(CASES)("$name: the guard writes v2 events, decides as the fixture expects, and its spend equals the state model's", c => {
    const steps = traced.get(c.name)!;
    expect(steps.map(step => step.verdict)).toEqual(c.steps.map(step => step.expect));
    for (const step of steps) {
      expect(step.guardEvent.type).toBe(step.verdict === 0 ? "orynq.conduct.guard.action.v2" : "orynq.conduct.guard.denial.v2");
      const window = step.action.timestamp / worldOf(c).mandate.spendCap.windowSeconds;
      expect(window === step.state.windowIndex ? step.state.spent : 0n).toBe(step.runtimePrior);
    }
  });

  it.each(CASES)("$name: each step discloses the recorded decision, K2 and the run's state commitments, and the steps chain", async c => {
    const world = worldOf(c);
    const statements: Record<string, Uint8Array | bigint>[] = [];
    for (const step of traced.get(c.name)!) {
      if (UNPROVABLE.includes(step.verdict)) {
        expect(() => openingOf(step, world)).toThrow("NON_MEMBERSHIP_UNPROVABLE: non-membership not provable");
        continue;
      }
      const disclosed = await runStep2(openingOf(step, world)) as Record<string, Uint8Array | bigint>;
      expect(disclosed).toEqual(await productStatement(step, world));
      expect(Object.keys(disclosed)).toEqual([...STEP2_FIELDS]);
      statements.push(disclosed);
    }
    if (statements.length === c.steps.length) {
      await expect(chain(statements as unknown as RollStatement[])).resolves.toBeUndefined();
      expect(statements[0]!.stateIn).toEqual(stateReference(initialState()));
      for (let i = 1; i < statements.length; i++) expect(statements[i]!.stateIn, `step ${i}`).toEqual(statements[i - 1]!.stateOut);
    }
  });

  it("the v2 atoms are the v2 mandate's own: the asset as its domain-separated v2 digest and the mandate's v2 roots, never the v1 ones", () => {
    const world = v2World(worldOf(CASES[0]!));
    const { mandate } = world;
    const atoms = atomsV2Of(world);
    expect(Buffer.from(atoms.assetDigest).toString("hex")).toBe(assetDigestHex(mandate.spendCap.asset));
    expect(Buffer.from(atoms.assetDigest).equals(createHash("sha256").update(mandate.spendCap.asset).digest())).toBe(false);
    expect([atoms.counterpartyRoot, atoms.egressRoot]).toEqual([mandate.counterpartyAllowlistRootV2, mandate.egressAllowlistRootV2]);
    expect([atoms.counterpartyRoot, atoms.egressRoot]).toEqual([allowlistRootV2(world.counterparties), allowlistRootV2(world.egress!)]);
    expect(Buffer.from(atoms.counterpartyRoot).equals(Buffer.from(mandate.counterpartyAllowlistRoot))).toBe(false);
    expect(atomsV2Of(v2World(worldOf(CASES.find(c => c.name === "deny-all")!))).egressRoot).toEqual(new Uint8Array(32));
  });
});

/** One honest step of each v2 class: a payment at the cap exactly, and a denial 4 one unit over it. */
const REPRESENTATIVES: readonly (readonly [string, string, number])[] = [
  ["st2_pa", "cap-exact", 0], ["st2_pd1", "before notBefore", 0], ["st2_pd2", "notAfter exclusive", 0], ["st2_pd3", "asset mismatch", 0],
  ["st2_pd4", "cumulative", 2], ["st2_ea", "egress allowed", 0], ["st2_ed1", "egress early", 0], ["st2_ed2", "egress expiry", 0], ["st2_ed6", "deny-all", 0],
];
const caseOf = (name: string): FixtureCase => CASES.find(c => c.name === name)!;
const representative = (id: string): { opening: StepOpeningV2; step: TracedStepV2; world: StepWorld } => {
  const [, name, at] = REPRESENTATIVES.find(([circuit]) => circuit === id)!;
  const world = worldOf(caseOf(name));
  const step = traced.get(name)![at]!;
  return { opening: openingOf(step, world), step, world };
};
const CLASS_IDS = REPRESENTATIVES.map(([id]) => id);
const BINDING = /^failed assert: (hex opening|event hash link|rolling root mismatch)$/;
const SEGMENT = /^st2_\w+?_(amount|asset|counterparty|destination|ts|actionDigest|enforcedAt|mandateCommitment|dataSeq|id|traceSeq|iso|vis|eventHex)$/;

// The mutations of a witness the table must hold, counted from the witness alone.
function expectedMutations(value: StepWitness): number {
  if (value instanceof Uint8Array) return value.reduce((n, b) => n + (b > 0 ? 1 : 0) + (b < 255 ? 1 : 0), 0);
  if (Array.isArray(value)) return 4 * value.length;
  return Object.values(value as MandateAtoms).reduce<number>((n, part) => n + (part instanceof Uint8Array ? 2 : part === 0n || part === MAX_U64 ? 1 : 2), 0);
}

describe("T-C04 v2: every public field and every witness of a v2 step is bound", () => {
  it("has an honest representative of every v2 class", () => {
    expect(CLASS_IDS.map(id => representative(id).opening.circuit)).toEqual(CLASS_IDS);
    expect([...CLASS_IDS].sort()).toEqual(Object.keys(STEP2_CLASSES).sort());
  });

  it.each(CLASS_IDS)("%s: every public field moved is refused", async id => {
    const { opening, world } = representative(id);
    expect(await outcome(opening), "honest control").toBe("accepted");
    const accepted: string[] = [];
    let tried = 0;
    const attempt = async (label: string, claim: Record<string, Uint8Array | bigint>) => {
      tried += 1;
      const result = await outcome(withClaim2(opening, claim));
      if (!refusedByAssert(result)) accepted.push(`${label}: ${result}`);
    };
    for (const field of STEP2_FIELDS.filter(f => f !== "verdict")) {
      for (const variant of fieldVariants(field, opening.statement[field]!)) await attempt(`${field} = ${String(variant)}`, { [field]: variant });
    }
    const { spendCap } = world.mandate;
    await attempt("K2 of another mandate", { atoms: atomsReference(v2World({ ...world, mandate: { ...world.mandate, spendCap: { ...spendCap, amount: spendCap.amount ^ 1n } } }).mandate) });
    await attempt("the state commitment under another salt", { stateIn: stateReference({ ...opening.context.state, salt: Uint8Array.from(SALT, b => b ^ 1) }) });
    // A denial in the window and at the clocks of the state it opens writes that state back; any other step moves it.
    const unmoved = Buffer.from(opening.statement.stateIn as Uint8Array).equals(Buffer.from(opening.statement.stateOut as Uint8Array));
    expect(unmoved).toBe(id === "st2_pd4");
    if (!unmoved) await attempt("the state out left at the state in", { stateOut: opening.statement.stateIn! });
    for (let verdict = 0n; verdict < 256n; verdict++) if (verdict !== opening.statement.verdict) await attempt(`verdict = ${verdict}`, { verdict });
    expect(accepted, "mutation accepted").toEqual([]);
    expect(tried).toBeGreaterThanOrEqual(3 * 7 + 2 + 255);
  });

  it.each(CLASS_IDS)("%s: every witness mutation is refused, and every event segment is bound to the event hash", async id => {
    const { opening } = representative(id);
    expect(await outcome(opening), "honest control").toBe("accepted");
    const table = stepMutations(opening);
    expect([...table.keys()]).toEqual(Object.keys(opening.witnesses));
    for (const [name, mutations] of table) expect(mutations.length, name).toBe(expectedMutations(opening.witnesses[name]!));
    expect(await acceptedMutations(opening, table, STEPS2_UNIT), "mutation accepted").toEqual([]);
    const unbound: string[] = [];
    for (const [name, mutations] of table) {
      if (!SEGMENT.test(name)) continue;
      // A moved character can leave its class, which its own check refuses first; one of the first moves stays in it.
      const results = await Promise.all(mutations.slice(0, 4).map(({ value }) => outcome({ ...opening, witnesses: { ...opening.witnesses, [name]: value } })));
      if (!results.some(result => BINDING.test(result))) unbound.push(name);
    }
    expect(unbound, "segments with no rejection by the hash link").toEqual([]);
  }, 600_000);
});

// Each lie a prover can tell beside the event bytes, with K2, the window and both state commitments re-derived from it.
const lies = (o: StepOpeningV2): [string, Partial<StepOpeningV2["context"]>][] => {
  const { atoms, state } = o.context;
  const lie = (change: Partial<MandateAtoms>) => ({ atoms: { ...atoms, ...change } });
  const held = (change: Partial<StepStateV2>) => ({ state: { ...state, ...change } });
  return [
    ["a window spend of 0", held({ spent: 0n })], ["a window spend of 2^64-1", held({ spent: MAX_U64 })], ["a window spend one more", held({ spent: state.spent + 1n })],
    ["another window held", held({ windowIndex: state.windowIndex + 1n })], ["a later clock held", held({ lastGuardClock: MAX_U64 })],
    ["a validity window from 0", lie({ notBefore: 0n })], ["a validity window to 2^64-1", lie({ notAfter: MAX_U64 })],
    ["a validity window that has not begun", lie({ notBefore: atoms.notAfter - 1n })], ["a validity window that ended at 1", lie({ notBefore: 0n, notAfter: 1n })],
    ["a cap of 0", lie({ capAmount: 0n })], ["a cap of 2^64-1", lie({ capAmount: MAX_U64 })],
    ["the other egress mode", lie({ egressMode: atoms.egressMode ^ 1n })], ["another mandated asset", lie({ assetDigest: Uint8Array.from(atoms.assetDigest, b => b ^ 1) })],
    ["another counterparty root", lie({ counterpartyRoot: Uint8Array.from(atoms.counterpartyRoot, b => b ^ 1) })],
    ["another egress root", lie({ egressRoot: Uint8Array.from(atoms.egressRoot, b => b ^ 1) })],
    ["a validity window to 2^64-1 and another mandated asset", lie({ notAfter: MAX_U64, assetDigest: Uint8Array.from(atoms.assetDigest, b => b ^ 1) })],
    ["a validity window to 2^64-1 and the other egress mode", lie({ notAfter: MAX_U64, egressMode: atoms.egressMode ^ 1n })],
  ];
};

describe("T-C04 v2: a step circuit never accepts a verdict other than the decision its event records", () => {
  it.each(CLASS_IDS)("%s: under every lie about the state or the mandate atoms, with K2 and the state re-derived, only the recorded decision is accepted", async id => {
    const { opening } = representative(id);
    const recorded = opening.statement.verdict as bigint;
    const accepted: string[] = [];
    const reasons = new Set<string>();
    for (const [label, context] of lies(opening)) {
      for (let verdict = 0n; verdict < 8n; verdict++) {
        const result = await outcome(rederivedStep2(opening, { context }, { verdict }));
        if (result === "accepted" ? verdict !== recorded : !refusedByAssert(result)) accepted.push(`${label}, claiming verdict ${verdict}: ${result}`);
        reasons.add(result);
      }
    }
    expect(accepted, "mutation accepted").toEqual([]);
    expect([...reasons]).toContain("failed assert: recorded decision");
  });

  it("st2_pd4: a lower window spend makes the cap rule allow the payment the guard denied, and the recorded denial refuses it", async () => {
    const { opening } = representative("st2_pd4");
    expect(await outcome(rederivedStep2(opening, { context: { state: { ...opening.context.state, spent: 0n } } }, { verdict: 0n }))).toBe("failed assert: recorded decision");
  });

  it.each(CLASS_IDS)("%s: an event crafted to contradict its record, with its hashes and statement re-derived, is refused", async id => {
    const { opening } = representative(id);
    const text = (s: string) => new TextEncoder().encode(s);
    const payment = opening.kind.startsWith("payment");
    const party = payment ? "counterparty" : "destination";
    const forgeries: [string, StepOpeningV2, RegExp][] = [
      ["another action digest", rederivedStep2(opening, { segments: { actionDigest: text("ab".repeat(32)) } }), /^failed assert: action digest link$/],
      ["an uppercase party digest", rederivedStep2(opening, { segments: { [party]: text("AB".repeat(32)) } }), /^failed assert: noncanonical hex$/],
      ["an uppercase mandate commitment", rederivedStep2(opening, { segments: { mandateCommitment: text("AB".repeat(32)) } }), /^failed assert: noncanonical hex$/],
      ["an uppercase id", rederivedStep2(opening, { segments: { id: text(Buffer.from(opening.segments.id!).toString().toUpperCase()) } }), /^failed assert: uuid$/],
      ["a trace time without its Z", rederivedStep2(opening, { segments: { iso: text(Buffer.from(opening.segments.iso!).toString().replace("Z", "z")) } }), /^failed assert: iso8601$/],
      ["another visibility", rederivedStep2(opening, { segments: { vis: text("Private") } }), /^failed assert: visibility$/],
      ["a guard log position with a /", rederivedStep2(opening, { segments: { dataSeq: text(`${"0".repeat(19)}/`) } }), /^failed assert: decimal digit$/],
      ["a trace sequence of :", rederivedStep2(opening, { segments: { traceSeq: text(":") } }), /^failed assert: decimal digit$/],
      ["an action time with a space", rederivedStep2(opening, { segments: { ts: text(` ${"0".repeat(18)}3`) } }), /^failed assert: decimal digit$/],
      ["a guard clock with a :", rederivedStep2(opening, { segments: { enforcedAt: text(`${"0".repeat(19)}:`) } }), /^failed assert: decimal digit$/],
      ["an uppercase action digest", rederivedStep2(opening, { segments: { actionDigest: text(Buffer.from(opening.segments.actionDigest!).toString().toUpperCase()) } }), /^failed assert: noncanonical hex$/],
      ...(payment ? [
        ["an amount of 0", rederivedStep2(opening, { segments: { amount: text("0".repeat(20)) } }), /^failed assert: decimal nonzero$/],
        ["an amount with a :", rederivedStep2(opening, { segments: { amount: text(`${"0".repeat(19)}:`) } }), /^failed assert: decimal digit$/],
        ["an uppercase asset digest", rederivedStep2(opening, { segments: { asset: text("AB".repeat(32)) } }), /^failed assert: noncanonical hex$/],
      ] as [string, StepOpeningV2, RegExp][] : []),
    ];
    for (const [label, forged, refusal] of forgeries) expect(await outcome(forged), label).toMatch(refusal);
    const other = Uint8Array.from(opening.witnesses[`${id}_commitment`] as Uint8Array, b => b ^ 1);
    expect(await outcome(rederivedStep2(opening, { context: { commitment: other } })), "another mandate's commitment").toBe("failed assert: hex opening");
  });

  it.each(CLASS_IDS)("%s: the witnesses of one step under the statement of another step of its class are refused", async id => {
    const [, name, at] = REPRESENTATIVES.find(([circuit]) => circuit === id)!;
    const world = worldOf(caseOf(name));
    const a = openingOf(traced.get(name)![at]!, world);
    const b = openingOf((await runCaseV2(caseOf(name)))[at]!, world);
    expect([a.circuit, b.circuit]).toEqual([id, id]);
    expect(await outcome(b), "honest control").toBe("accepted");
    expect(Buffer.from(a.segments.id!).equals(Buffer.from(b.segments.id!))).toBe(false);
    for (const statement of [b.statement, { ...a.statement, rollAfter: b.statement.rollAfter! }]) {
      expect(await outcome({ ...a, statement }), "mutation accepted").toBe("failed assert: rolling root mismatch");
    }
    expect(await outcome({ ...a, witnesses: { ...a.witnesses, [`${id}_eventHex`]: b.witnesses[`${id}_eventHex`]! } }), "mutation accepted").toBe("failed assert: hex opening");
  });

  it("st2_pa: the action fields under an action digest that is not theirs are refused by the digest link", async () => {
    const { opening } = representative("st2_pa");
    const kept = opening.segments.actionDigest!;
    const text = (s: string) => new TextEncoder().encode(s);
    for (const [name, bytes] of [["amount", `${"0".repeat(19)}8`], ["asset", "cd".repeat(32)], ["counterparty", "ef".repeat(32)], ["ts", `${"0".repeat(19)}2`]] as const) {
      const forged = rederivedStep2(opening, { segments: { [name]: text(bytes), actionDigest: kept } });
      expect(await outcome(forged), name).toBe("failed assert: action digest link");
    }
  });
});

describe("T-C04 v2: real-width uint64 edges", () => {
  const world = maxWorld();
  const payment = (amount: bigint, timestamp: bigint): PaymentAction => ({ kind: "payment", asset: world.mandate.spendCap.asset, amount, counterparty: world.counterparties[0]!, timestamp });
  // An allowed payment of 2^64-1 under a cap of 2^64-1, then a payment of 1 that would wrap the window spend to 0, then a
  // payment at the action time and guard clock 2^64-1, past the validity window.
  const run = traceWorldV2(world, [{ action: payment(MAX_U64, 5n) }, { action: payment(1n, 6n) }, { action: payment(1n, MAX_U64) }]);

  it("the guard allows the full cap, denies the payment that crosses 2^64 as over the cap, and expires the step at 2^64-1", async () => {
    expect((await run).map(step => step.verdict)).toEqual([0, 4, 2]);
    expect((await run)[1]!.runtimePrior).toBe(MAX_U64);
  });

  it("amount and cap at 2^64-1: the step allows the payment and carries a window spend of 2^64-1", async () => {
    const [first] = await run;
    const opening = openingOf(first!, world);
    expect(opening.circuit).toBe("st2_pa");
    expect(Buffer.from(opening.segments.amount!).toString()).toBe("18446744073709551615");
    expect(await runStep2(opening)).toEqual(await productStatement(first!, world));
    expect(opening.next.spent).toBe(MAX_U64);
  });

  it("a window spend that crosses 2^64 is refused as over the cap, never wrapped", async () => {
    const [, second] = await run;
    const opening = openingOf(second!, world);
    expect(opening.circuit).toBe("st2_pd4");
    expect(await runStep2(opening)).toEqual(await productStatement(second!, world));
    // The wrapped spend, (2^64-1) + 1 mod 2^64 = 0, claimed as an allowed payment with its state.
    const wrapped = stateReference({ ...second!.state, spent: 0n, lastTimestamp: 6n, lastGuardClock: 6n });
    expect(await outcome(withClaim2(opening, { verdict: 0n, stateOut: wrapped }))).toBe("failed assert: verdict mismatch");
    expect(await checkStep2(opening)).toEqual(await productStatement(second!, world));
  });

  it("action time and guard clock at 2^64-1: the step proves the expiry the guard recorded", async () => {
    const [, , third] = await run;
    const opening = openingOf(third!, world);
    expect(opening.circuit).toBe("st2_pd2");
    expect(Buffer.from(opening.segments.ts!).toString()).toBe("18446744073709551615");
    expect(await runStep2(opening)).toEqual(await productStatement(third!, world));
  });

  it("guard sequence at 2^64-1: the step discloses it, and a real guard allows the same action", async () => {
    const step = await maxSequenceStep(world);
    const runtime = new MandateGuard({
      mandate: world.mandate, counterpartyAllowlist: world.counterparties, egressAllowlist: world.egress!, history: "fresh",
      now: () => step.action.timestamp, eventVersion: 2, onEvent: (event, previous) => new MemoryGuardLog().append(event, previous),
    }).enforce(step.action);
    expect(runtime).toEqual({ allowed: true });
    const opening = openingOf(step, world);
    expect(Buffer.from(opening.segments.dataSeq!).toString()).toBe("18446744073709551615");
    const disclosed = await runStep2(opening) as Record<string, unknown>;
    expect(disclosed.dataSeq).toBe(MAX_U64);
    expect(await checkStep2(opening)).toEqual(disclosed);
  }, 600_000);

  // With its JS cast check stripped, a step whose value only feeds a comparison reaches ZKIR, whose bit bound refuses
  // it; one whose value is also hashed as a Uint<64> stops earlier, where the runtime refuses to encode it.
  it.each([
    ["dataSeq", /^'check' returned an error: Error: Bit bound failed: [0-9a-f]+ is not 64-bit$/],
    ["ts", /^invalid alignment supplied$/],
    ["enforcedAt", /^invalid alignment supplied$/],
    ["amount", /^invalid alignment supplied$/],
  ] as const)("a %s of 2^64 is refused by the uint64 cast, and never reaches an accepted transcript", async (name, stripped) => {
    const [first] = await run;
    const opening = rederivedStep2(openingOf(first!, world), { segments: { [name]: new TextEncoder().encode("18446744073709551616") } });
    expect(await outcome(opening)).toMatch(/cast from Field or Uint value to smaller Uint value failed/);
    await expect(checkStep2(opening)).rejects.toThrow(stripped);
  }, 600_000);
});

describe("T-C03/T-C04 v2 at the ZKIR layer, on copies whose generated JS checks nothing", () => {
  it.each(CLASS_IDS)("%s: check accepts the honest step and discloses its statement", async id => {
    const { opening, step, world } = representative(id);
    expect(await checkStep2(opening)).toEqual(await productStatement(step, world));
  }, 600_000);

  it.each(["st2_pa", "st2_pd4", "st2_ea"])("%s: check refuses a moved public field, a lie about the state, a moved atom, a junk path and a moved window", async id => {
    const { opening } = representative(id);
    const refused = async (label: string, forged: StepOpeningV2) => expect(checkStep2(forged), label).rejects.toThrow(/Failed direct assertion/);
    for (const field of ["rollAfter", "atoms", "verdict", "dataSeq", "traceSeq", "stateIn", "stateOut"]) {
      await refused(`${field} moved`, withClaim2(opening, { [field]: fieldVariants(field, opening.statement[field]!).at(-1)! }));
    }
    if (id !== "st2_ea") {
      const crossed = id === "st2_pa" ? { spent: opening.context.atoms.capAmount, verdict: 4n } : { spent: 0n, verdict: 0n };
      await refused("a window spend that changes the verdict, claimed with it",
        rederivedStep2(opening, { context: { state: { ...opening.context.state, spent: crossed.spent } } }, { verdict: crossed.verdict }));
    }
    const table = stepMutations(opening);
    for (const witness of ["atoms", "window", "path", "commitment", "actionDigest", "state", "eventBytes"]) {
      const { label, value } = table.get(`${id}_${witness}`)![0]!;
      await refused(label, { ...opening, witnesses: { ...opening.witnesses, [`${id}_${witness}`]: value } });
    }
  }, 600_000);
});
