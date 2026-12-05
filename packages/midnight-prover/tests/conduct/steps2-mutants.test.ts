import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { allowlistLeaf, buildAllowlistRoot, compareBytes } from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { allowlistPath } from "../../scripts/conduct/template.mjs";
import { loadUnit, unitDir } from "./harness.js";
import type { PathStep, StepOpeningV2, StepStateV2 } from "../../src/conduct/step-opening.js";
import { checkOutcome, STEP_FIXTURE, stepMutations, stepOutcome, worldOf } from "./steps.js";
import { nonLeafClaims, openingOf, rederivedStep2, runCaseV2, STEPS2_EQUIVALENT_MUTANTS, STEPS2_MUTANTS, STEPS2_UNIT, withClaim2 } from "./steps2.js";

const text = (s: string) => new TextEncoder().encode(s);

// The honest step of a fixture case in its v2 class.
async function honest(name: string, at = 0): Promise<StepOpeningV2> {
  const c = STEP_FIXTURE.cases.find(x => x.name === name)!;
  return openingOf((await runCaseV2(c))[at]!, worldOf(c));
}

/** The labels of the forgeries `unit` accepts. */
async function acceptedBy(unit: string, forgeries: readonly (readonly [string, StepOpeningV2])[]): Promise<string[]> {
  const out: string[] = [];
  for (const [label, forged] of forgeries) if (await stepOutcome(forged, unit) === "accepted") out.push(label);
  return out;
}

// A state commitment that leaves the salt out: what a commitment that does not bind its salt discloses.
const le8 = (value: bigint) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
};
const unsalted = (s: StepStateV2) => {
  const domain = Buffer.alloc(32);
  domain.write("orynq:conduct:state:v2", "ascii");
  return new Uint8Array(createHash("sha256").update(Buffer.concat([domain, le8(s.windowIndex), le8(s.spent), le8(s.lastTimestamp), le8(s.lastGuardClock)])).digest());
};

const members = ["party-0", "party-1", "party-2"];
async function walk(unit: string, leaf: Uint8Array, path: readonly PathStep[]): Promise<Uint8Array | string> {
  const { pureCircuits } = await loadUnit(unit);
  try {
    return (pureCircuits.allowlist_root_d2 as unknown as (leaf: Uint8Array, path: readonly PathStep[]) => Uint8Array)(leaf, path);
  } catch (error) {
    return (error as Error).message;
  }
}
const reaches = async (unit: string, member: string, path: readonly PathStep[]) => {
  const result = await walk(unit, allowlistLeaf(member), path);
  return typeof result !== "string" && compareBytes(result, buildAllowlistRoot(members)) === 0;
};

// The forgeries each mutant is killed by; the unit refuses every one, and the mutant's own checks accept at least one.
const FORGERIES: Readonly<Record<string, () => Promise<(readonly [string, StepOpeningV2])[]>>> = {
  // A lower window spend makes the cap rule allow the payment the guard denied, claimed as allowed.
  step2_no_recorded_decision: async () => {
    const o = await honest("cumulative", 2);
    return [["a denial 4 stated as allowed", rederivedStep2(o, { context: { state: { ...o.context.state, spent: 0n } } }, { verdict: 0n })]];
  },
  step2_verdict_unbound: async () => {
    const o = await honest("deny-all");
    return [0n, 1n, 2n, 3n, 4n, 5n, 7n].map(verdict => [`a denial 6 stated as verdict ${verdict}`, withClaim2(o, { verdict })] as const);
  },
  step2_no_action_digest_link: async () => [["an action digest that is not the action's", rederivedStep2(await honest("egress allowed"), { segments: { actionDigest: text("ab".repeat(32)) } })]],
  step2_no_commitment_link: async () => {
    const o = await honest("before notBefore");
    const other = Uint8Array.from(o.witnesses.st2_pd1_commitment as Uint8Array, b => b ^ 1);
    return [["K2 over a commitment the event does not hold", rederivedStep2(o, { context: { commitment: other } })]];
  },
  step2_window_index_unbound: async () => {
    const o = await honest("notAfter exclusive");
    const { q, r, rClock } = o.witnesses.st2_pd2_window as { q: bigint; r: bigint; rClock: bigint };
    return [["the state advanced to another spend window", rederivedStep2(o, { context: { window: { q: q + 1n, r, rClock } } })]];
  },
  step2_asset_unchecked: async () => [["an allowed payment in another asset", rederivedStep2(await honest("cap-exact"), { segments: { asset: text("cd".repeat(32)) } })]],
  step2_member_unchecked: async () => {
    const o = await honest("cumulative", 2);
    return stepMutations(o).get("st2_pd4_path")!.map(({ label, value }) => [label, { ...o, witnesses: { ...o.witnesses, st2_pd4_path: value } }] as const);
  },
  // A guard clock in the spend window after the action's.
  window2_remainder_unchecked: async () => [["a clock in the next spend window", rederivedStep2(await honest("egress allowed"), {
    segments: { enforcedAt: text(`${"0".repeat(19)}4`) }, context: { window: { q: 0n, r: 3n, rClock: 4n } },
  })]],
  // Another trace's event bytes under this step's event hash and rolling root.
  open2_no_hash_link: async () => {
    const o = await honest("asset mismatch");
    return [["event bytes that do not hash to the event hash", { ...o, witnesses: { ...o.witnesses, st2_pd3_id: text("00000000-0000-4000-8000-000000000000") } }]];
  },
  state2_in_unchecked: async () => {
    const o = await honest("cumulative", 1);
    return [["the step opened under a state of no spend", rederivedStep2(o, { context: { state: { ...o.context.state, spent: 0n } } }, { stateIn: o.statement.stateIn! })]];
  },
  state2_salt_unbound: async () => {
    const o = await honest("cap-exact");
    const state = { ...o.context.state, salt: Uint8Array.from(o.context.state.salt, b => b ^ 1) };
    const forged = rederivedStep2(o, { context: { state } });
    return [["a state committed without its salt", withClaim2(forged, { stateIn: unsalted(state), stateOut: unsalted(forged.next) })]];
  },
  state2_out_unadvanced: async () => {
    const o = await honest("cap-exact");
    return [["an allowed payment whose state is not charged", withClaim2(o, { stateOut: o.statement.stateIn! })]];
  },
  state2_clock_unchecked: async () => {
    const o = await honest("cumulative", 1);
    return [["an action time before the state's", rederivedStep2(o, { context: { state: { ...o.context.state, lastTimestamp: actionTime(o) + 1n } } })]];
  },
  // The guard clock still moves forward; only the action time moves back.
  state2_ts_monotone_dropped: async () => {
    const o = await honest("cumulative", 1);
    return [["an action time before the state's, under an earlier guard clock", rederivedStep2(o, { context: { state: { ...o.context.state, lastTimestamp: actionTime(o) + 1n, lastGuardClock: 0n } } })]];
  },
  state2_window_backwards_unchecked: async () => {
    const o = await honest("cumulative", 1);
    return [["a state in a later spend window, whose spend the step then does not read", rederivedStep2(o, { context: { state: { ...o.context.state, windowIndex: o.context.state.windowIndex + 1n } } })]];
  },
  member2_leaf_unwrapped: nonLeafClaims,
  member2_unwrapped_zero_root: nonLeafClaims,
};

// The gadget mutants, judged through the steps2 unit's own probe of the path gadget.
const PROBE_KILLS: Readonly<Record<string, (unit: string) => Promise<string[]>>> = {
  allowlist2_inactive_level_free: async unit => {
    const promoted = members.find(m => (allowlistPath(members, m, 2).path as PathStep[]).some(step => !step.active))!;
    const path = allowlistPath(members, promoted, 2).path as PathStep[];
    return await reaches(unit, promoted, path.map(step => (step.active ? step : { ...step, sibRight: true }))) ? ["an inactive level with a direction"] : [];
  },
  allowlist2_direction_ignored: async unit => {
    const missed: string[] = [];
    for (const member of members) if (!await reaches(unit, member, allowlistPath(members, member, 2).path as PathStep[])) missed.push(`${member} misses the root by its own path`);
    return missed;
  },
};

const actionTime = (o: StepOpeningV2) => BigInt(Buffer.from(o.segments.ts!).toString("latin1"));

const MUTANTS: { id: string; file: string; unit?: string; zkir?: boolean }[] = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../circuits/conduct/mutants.json"), "utf8"));
const ZKIR_MARKED = MUTANTS.filter(m => m.zkir === true && STEPS2_MUTANTS.includes(m.id)).map(m => m.id);

describe("the steps2 discrimination mutants are killed, with the compiled unit as the control in the same test", () => {
  it("names a kill for exactly the steps2 mutants in mutants.json", () => {
    expect([...Object.keys(FORGERIES), ...Object.keys(PROBE_KILLS), ...STEPS2_EQUIVALENT_MUTANTS].sort()).toEqual([...STEPS2_MUTANTS].sort());
    expect(MUTANTS.filter(m => m.file === "steps2.generated.compact" || m.unit === "steps2").map(m => m.id).sort()).toEqual([...STEPS2_MUTANTS].sort());
  });

  it.each(Object.keys(FORGERIES))("%s: the unit refuses every forgery by an assert, and the mutant's own checks accept one", async id => {
    const forgeries = await FORGERIES[id]!();
    for (const [label, forged] of forgeries) expect(await stepOutcome(forged, STEPS2_UNIT), `control: ${label}`).toMatch(/^failed assert: /);
    expect(await acceptedBy(`mutants/${id}`, forgeries), `mutant ${id} survived`).not.toEqual([]);
  });

  it.each(Object.entries(PROBE_KILLS))("%s: the unit's path gadget judges every path as its test expects, and the mutant's does not", async (id, kill) => {
    expect(await kill(STEPS2_UNIT), "control").toEqual([]);
    expect(await kill(`mutants/${id}`), `mutant ${id} survived`).not.toEqual([]);
  });

  // The ZKIR leg: the unit's compiled constraints refuse the forgery, and the marked mutant's own constraints accept it.
  it.each(ZKIR_MARKED)("%s at ZKIR: the unit's constraints refuse the forgery, and the mutant's accept it", async id => {
    const accepted: string[] = [];
    for (const [label, forged] of await FORGERIES[id]!()) {
      expect(await checkOutcome(forged, STEPS2_UNIT), `control: ${label}`).toMatch(/Failed direct assertion/);
      if (await checkOutcome(forged, `mutants/${id}`) === "accepted") accepted.push(label);
    }
    expect(accepted, `mutant ${id} survived at ZKIR`).not.toEqual([]);
  }, 600_000);

  // The kill rules' own control: an equivalent mutant judges every honest step and every forgery as the unit does.
  it.each(STEPS2_EQUIVALENT_MUTANTS)("%s survives: the honest steps are accepted and every non-leaf membership claim refused, as by the unit", async id => {
    const judged = async (unit: string) => Promise.all([await honest("cap-exact"), await honest("egress allowed"), ...(await nonLeafClaims()).map(([, o]) => o)]
      .map(o => stepOutcome(o, unit)));
    const control = await judged(STEPS2_UNIT);
    expect(control.slice(0, 2)).toEqual(["accepted", "accepted"]);
    expect(await judged(`mutants/${id}`)).toEqual(control);
  });

  it("mock-compiles exactly the marked steps2 mutants: the recorded decision and the three state commitment checks", () => {
    expect(ZKIR_MARKED.sort()).toEqual(["state2_in_unchecked", "state2_out_unadvanced", "state2_salt_unbound", "step2_no_recorded_decision"]);
    expect(STEPS2_MUTANTS.filter(id => existsSync(join(unitDir(`mutants/${id}`), "zkir/st2_pa.bzkir"))).sort()).toEqual(ZKIR_MARKED);
  });
});
