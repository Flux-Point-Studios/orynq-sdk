import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import { CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, mandateCommitmentHex, type ConductReplayCursor } from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { replayCursor, replayDeployState, type ReplayCheckpoint, type ReplayContract } from "../../src/conduct-replay.js";
import { endorse, endorsersFor, PINNED_KEYS, readOf } from "./endorsing.js";
import { loadUnit } from "./harness.js";
import {
  deployReplay, deployState, genesisCheckpoint, REPLAY_MUTANTS, replayBuild, tracedPayments, withFieldsOf, type RecordedPayment, type ReplayDeployment,
} from "./replay.js";
import { runCase, STEP_FIXTURE, stepOpeningOf, stepWitnessFunctions, worldOf, type StepOpening } from "./steps.js";

const cumulative = STEP_FIXTURE.cases.find(c => c.name === "cumulative")!;
// Cap 9 in windows of 4 s.
const world = worldOf(cumulative);
const pay = (seq: bigint, at: bigint, amount: bigint, priorSpent: bigint, extra: Partial<RecordedPayment> = {}): RecordedPayment => ({ seq, at, amount, priorSpent, ...extra });

/** A replay poised before its last step: the deployment, with every earlier step accepted in JS, and that step. */
interface Poised { readonly deployment: ReplayDeployment; readonly last: StepOpening }

// The first of `openings` opens a checkpoint at the genesis cursor; the rest follow in it.
async function inOneCheckpoint(unit: string, openings: readonly StepOpening[]): Promise<Poised> {
  const deployment = await deployReplay(genesisCheckpoint(openings[0]!.statement.atoms as Uint8Array, openings.map(o => o.statement.rollAfter as Uint8Array)), unit);
  for (const o of openings.slice(0, -1)) deployment.js(o);
  return { deployment, last: openings.at(-1)! };
}

// The openings of a real guard's trace of the fixture case `name`.
async function fixtureOpenings(name: string): Promise<StepOpening[]> {
  const c = STEP_FIXTURE.cases.find(entry => entry.name === name)!;
  return (await runCase(c, 0)).map(e => stepOpeningOf(e, worldOf(c)));
}

// One genuine payment, replayed in the genesis checkpoint `pin` makes from its atoms and root.
async function pinnedFor(unit: string, pin: (atoms: Uint8Array, root: Uint8Array) => ReplayCheckpoint): Promise<Poised> {
  const [o] = await tracedPayments(world, [pay(0n, 2n, 1n, 0n)]);
  return { deployment: await deployReplay(pin(o!.statement.atoms as Uint8Array, o!.statement.rollAfter as Uint8Array), unit), last: o! };
}

// The first `split` openings replay in a genesis checkpoint; the next one opens a second checkpoint at its end cursor.
async function acrossCheckpoints(unit: string, openings: readonly StepOpening[], split: number, start: (end: ConductReplayCursor) => ConductReplayCursor = end => end): Promise<Poised> {
  const atoms = openings[0]!.statement.atoms as Uint8Array;
  const first = await deployReplay(genesisCheckpoint(atoms, openings.slice(0, split).map(o => o.statement.rollAfter as Uint8Array)), unit);
  for (const o of openings.slice(0, split)) first.js(o);
  const last = openings[split]!;
  const deployment = await deployReplay({ atoms, height: 1n, predecessor: "ee".repeat(32), start: start(replayCursor(first.ledger())), targets: [last.statement.rollAfter as Uint8Array] }, unit);
  return { deployment, last };
}

interface Judged {
  /** The replay mutants this case's judgment kills. */
  readonly kills: readonly string[];
  /** The refusal the replay unit gives the last step, or "accepted". */
  readonly expected: RegExp | "accepted";
  poise(unit: string): Promise<Poised>;
}

// Each step sequence a real guard never writes or a checkpoint never pins, and honest ones, with how the replay must judge
// its last step.
const CASES: Readonly<Record<string, Judged>> = {
  "a trace sequence below the last one": {
    kills: ["replay_trace_unordered"], expected: /trace sequence must advance/,
    poise: async unit => inOneCheckpoint(unit, await tracedPayments(world, [pay(0n, 2n, 1n, 0n, { traceSeq: 5 }), pay(1n, 3n, 1n, 1n, { traceSeq: 2 })])),
  },
  "an action clock before the last one, in the same window, at the same guard clock": {
    kills: ["replay_clock_unordered"], expected: /clock moved backwards/,
    poise: async unit => inOneCheckpoint(unit, await tracedPayments(world, [pay(0n, 3n, 1n, 0n), pay(1n, 2n, 1n, 1n, { enforcedAt: 3n })])),
  },
  "a guard clock before the last one, at the same action time": {
    kills: ["replay_guard_clock_unordered"], expected: /clock moved backwards/,
    poise: async unit => inOneCheckpoint(unit, await tracedPayments(world, [pay(0n, 2n, 1n, 0n, { enforcedAt: 3n }), pay(1n, 2n, 1n, 1n)])),
  },
  // RT-253: 5 at 2 s and 5 at 3 s are both in window 0, against a cap of 9.
  "window 0 revisited after window 1, with its spend restarted": {
    kills: [], expected: /clock moved backwards/,
    poise: async unit => inOneCheckpoint(unit, await tracedPayments(world, [pay(0n, 2n, 5n, 0n), pay(1n, 5n, 1n, 0n), pay(2n, 3n, 5n, 0n)])),
  },
  "a window below the start cursor's, with no clock moving backwards": {
    kills: ["replay_window_unordered"], expected: /window moved backwards/,
    poise: async unit => {
      const [o] = await tracedPayments(world, [pay(0n, 3n, 5n, 0n)]);
      const deployment = await deployReplay({ atoms: o!.statement.atoms as Uint8Array, height: 1n, predecessor: "ee".repeat(32),
        start: { ...CONDUCT_GENESIS_CURSOR, windowIndex: 1n }, targets: [o!.statement.rollAfter as Uint8Array] }, unit);
      return { deployment, last: o! };
    },
  },
  "an over-cap approval stated at a zero prior spend after the predecessor's 5": {
    kills: ["replay_start_spend_dropped", "replay_window_reset_always", "replay_prior_spend_unchecked"], expected: /prior spend/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 2n, 5n, 0n), pay(1n, 3n, 5n, 0n)]), 1),
  },
  "a restarted guard log's sequence 0 within the cap, after the predecessor's sequence 0": {
    kills: ["replay_start_sequence_dropped", "replay_sequence_unchecked"], expected: /noncontiguous guard sequence/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 2n, 4n, 0n), pay(0n, 3n, 1n, 4n)]), 1),
  },
  "a trace sequence below the predecessor's last one": {
    kills: ["replay_start_trace_floor_dropped"], expected: /trace sequence must advance/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 2n, 1n, 0n, { traceSeq: 5 }), pay(1n, 3n, 1n, 1n, { traceSeq: 2 })]), 1),
  },
  "an over-cap approval stated at a zero prior spend in the predecessor's window 1": {
    kills: ["replay_start_window_dropped"], expected: /prior spend/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 5n, 5n, 0n), pay(1n, 6n, 5n, 0n)]), 1),
  },
  "an action clock before the predecessor's last one, at the same guard clock": {
    kills: ["replay_start_clock_dropped"], expected: /clock moved backwards/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 3n, 1n, 0n), pay(1n, 2n, 1n, 1n, { enforcedAt: 3n })]), 1),
  },
  "a guard clock before the predecessor's last one": {
    kills: ["replay_start_guard_clock_dropped"], expected: /clock moved backwards/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 2n, 1n, 0n, { enforcedAt: 3n }), pay(1n, 2n, 1n, 1n)]), 1),
  },
  "the honest continuation of a split fixture": {
    kills: ["replay_start_root_dropped", "replay_charge_dropped"], expected: "accepted",
    poise: async unit => acrossCheckpoints(unit, await fixtureOpenings("cumulative"), 1),
  },
  "a step that opens from a root other than the start cursor's": {
    kills: ["replay_prev_root_unchecked"], expected: /hex opening/,
    poise: async unit => acrossCheckpoints(unit, await fixtureOpenings("cumulative"), 1, end => ({ ...end, traceRoot: "ee".repeat(32) })),
  },
  "a genuine step under another mandate's atoms": {
    kills: ["replay_mandate_unchecked"], expected: /mandate does not match checkpoint/,
    poise: unit => pinnedFor(unit, (_atoms, root) => genesisCheckpoint(new Uint8Array(32), [root])),
  },
  "a genuine step toward another target root": {
    kills: ["replay_root_unchecked"], expected: /checkpoint target root mismatch/,
    poise: unit => pinnedFor(unit, atoms => genesisCheckpoint(atoms, [new Uint8Array(32)])),
  },
  // The constructor, called directly, pins a second root behind a size of one; replayDeployState pads with zero roots.
  "a step past the checkpoint's size, toward a root pinned beyond it": {
    kills: ["replay_complete_unchecked"], expected: /checkpoint replay complete/,
    poise: async unit => {
      const openings = await fixtureOpenings("cumulative");
      const atoms = openings[0]!.statement.atoms as Uint8Array;
      const roots = openings.slice(0, 2).map(o => o.statement.rollAfter as Uint8Array);
      const build = await replayBuild(unit);
      const state = withFieldsOf(await loadUnit(unit), replayDeployState(8, build, genesisCheckpoint(atoms, roots)),
        replayDeployState(8, build, genesisCheckpoint(atoms, roots.slice(0, 1))), ["targetCount"]);
      const deployment = await deployState(state, unit);
      deployment.js(openings[0]!);
      return { deployment, last: openings[1]! };
    },
  },
  "an approval after a denial in the same window, at the spend before the denial": {
    kills: ["replay_charge_on_denial"], expected: "accepted",
    poise: async unit => inOneCheckpoint(unit, await fixtureOpenings("denied consumes nothing")),
  },
  "an approval in a later window, at a fresh spend": {
    kills: ["replay_window_reset_never"], expected: "accepted",
    poise: async unit => inOneCheckpoint(unit, await fixtureOpenings("window edge")),
  },
};

const COUNT_REFUSED = /checkpoint size outside replay profile/;
// The replay constructor's judgment of a genesis checkpoint pinning three roots behind a size of `count`: "constructed",
// or its refusal. replayDeployState refuses any other size before the constructor runs, so this calls it directly.
async function construction(unit: string, count: bigint): Promise<string> {
  const { Contract } = await loadUnit(unit) as unknown as ReplayContract;
  const { traceRoot, ...counters } = CONDUCT_GENESIS_CURSOR;
  const roots = [1, 2, 3].map(n => new Uint8Array(32).fill(n));
  try {
    new Contract(stepWitnessFunctions({})).initialState(runtime.createConstructorContext(undefined, "00".repeat(32)), new Uint8Array(32), 0n,
      Buffer.from(CONDUCT_CHAIN_GENESIS_ROOT, "hex"), { traceRoot: Buffer.from(traceRoot, "hex"), ...counters }, roots, count);
    return "constructed";
  } catch (error) {
    if (error instanceof Error && error.name === "CompactError") return error.message;
    throw error;
  }
}

// The refusal an endorser holding the pinned replay build gives the honest genesis checkpoint of `unit`'s deployment, as it
// reads that deployment; "signed" where it signs.
async function endorsement(unit: string): Promise<string> {
  const [o] = await fixtureOpenings("cumulative") as [StepOpening];
  const deployment = await deployReplay(genesisCheckpoint(o.statement.atoms as Uint8Array, [o.statement.rollAfter as Uint8Array]), unit);
  deployment.js(o);
  const checkpoint = {
    network: "undeployed", contractAddress: deployment.address, provider: "local", guardRunId: "replay-mutants", mandateCommitment: mandateCommitmentHex(world.mandate),
    height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR, end: replayCursor(deployment.ledger()), verifierKeysDigest: PINNED_KEYS,
    measurementDigest: "66".repeat(32),
  };
  return endorse(await replayBuild(), endorsersFor(world.mandate)[0]!, checkpoint, readOf(world.mandate, deployment)).then(() => "signed", (error: Error) => error.message);
}

// The replay mutants whose kill is an endorser's refusal of the honest checkpoint their deployment replays.
const ENDORSER_KILLS = ["replay_sealed_start_dropped"];
// The replay mutants whose kill is the constructor's refusal of a checkpoint size, with the size.
const CONSTRUCTOR_KILLS: Readonly<Record<string, number>> = { replay_count_empty: 0, replay_count_unbounded: 4 };

// The JS judgment of the last step: "accepted", or the message of the contract's refusal. Any other error, such as a
// unit that is not compiled, propagates.
async function judgment(unit: string, c: Judged): Promise<string> {
  try {
    const { deployment, last } = await c.poise(unit);
    deployment.js(last);
    return "accepted";
  } catch (error) {
    if (error instanceof Error && error.name === "CompactError") return error.message;
    throw error;
  }
}
const asExpected = (c: Judged, outcome: string) => (c.expected === "accepted" ? outcome === "accepted" : c.expected.test(outcome));

interface Mutant { readonly id: string; readonly file: string; readonly unit?: string; readonly zkir?: true; readonly find: string }
const MUTANTS: readonly Mutant[] = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../circuits/conduct/mutants.json"), "utf8"));
const STATE = readFileSync(resolve(import.meta.dirname, "../../onchain/conduct-v1/state.compact"), "utf8");
// The span of state.compact a replay mutant edits; compile-conduct.mjs requires its find text to occur there exactly once.
const editOf = (m: Mutant) => ({ from: STATE.indexOf(m.find), to: STATE.indexOf(m.find) + m.find.length });
const STATE_MUTANTS = MUTANTS.filter(m => m.unit === "replay" && m.file === "state.compact");
// Every check the replay contract makes: an assert, or a gadget call whose only effect is its asserts.
const CHECKS = STATE.split("\n").flatMap((text, i, lines) => {
  const from = lines.slice(0, i).join("\n").length + (i === 0 ? 0 : 1);
  return /^\s*\w+\(.*\);$/.test(text) ? [{ line: i + 1, text: text.trim(), from, to: from + text.length }] : [];
});

// The ZKIR judgment of the last step: "accepted", or "refused" where the compiled constraints fail. The earlier steps run
// in the unit's JS.
async function zkJudgment(unit: string, c: Judged): Promise<string> {
  const { deployment, last } = await c.poise(unit);
  return deployment.zk(last).then(() => "accepted", (error: Error) => {
    if (/Failed direct assertion/.test(error.message)) return "refused";
    throw error;
  });
}
const ZKIR_KILLS = Object.entries(CASES).flatMap(([label, c]) => c.kills.filter(id => MUTANTS.find(m => m.id === id)?.zkir).map(id => [id, label, c] as const));

describe("the replay refuses every step that does not continue its checkpoint and accepts the honest ones, in JS and in its compiled constraints", () => {
  it.each(Object.entries(CASES))("%s", async (_label, c) => {
    const { deployment, last } = await c.poise("replay");
    if (c.expected === "accepted") {
      const checked = await deployment.zk(last);
      expect(deployment.js(last)).toEqual(checked);
    } else {
      await expect(deployment.zk(last)).rejects.toThrow(/Failed direct assertion/);
      expect(() => deployment.js(last)).toThrow(c.expected);
    }
  });

  it("constructs a checkpoint of one to three targets and refuses one of none or of four", async () => {
    for (const count of [1n, 2n, 3n]) expect(await construction("replay", count)).toBe("constructed");
    for (const count of [0n, 4n]) expect(await construction("replay", count)).toMatch(COUNT_REFUSED);
  });
});

describe("the replay discrimination mutants are killed, with the compiled unit as the control in the same test", () => {
  it("registers a mutant that drops or weakens each check of the replay contract", () => {
    expect(CHECKS.filter(c => c.text.startsWith("assert(")).length).toBe(STATE.split("assert(").length - 1);
    const unmutated = CHECKS.filter(c => !STATE_MUTANTS.some(m => editOf(m).from < c.to && editOf(m).to > c.from));
    expect(unmutated.map(c => `state.compact:${c.line} ${c.text}`)).toEqual([]);
  });

  it("compiles every mutant of the advance circuit to ZKIR, where its kill is checked too", () => {
    const advance = STATE.indexOf("circuit advance(");
    expect(STATE_MUTANTS.filter(m => editOf(m).from > advance && m.zkir !== true).map(m => m.id)).toEqual([]);
  });

  it("names a kill for exactly the replay mutants in mutants.json", () => {
    expect(MUTANTS.filter(m => m.unit === "replay").map(m => m.id).sort()).toEqual([...REPLAY_MUTANTS].sort());
    expect([...Object.values(CASES).flatMap(c => c.kills), ...ENDORSER_KILLS, ...Object.keys(CONSTRUCTOR_KILLS)].sort()).toEqual([...REPLAY_MUTANTS].sort());
    expect([...new Set(ZKIR_KILLS.map(([id]) => id))].sort()).toEqual(MUTANTS.filter(m => m.unit === "replay" && m.zkir).map(m => m.id).sort());
  });

  it.each(Object.entries(CASES).flatMap(([label, c]) => c.kills.map(id => [id, label, c] as const)))("%s: %s", async (id, _label, c) => {
    expect(asExpected(c, await judgment("replay", c)), "control").toBe(true);
    const mutant = await judgment(`mutants/${id}`, c);
    expect(c.expected === "accepted" ? mutant !== "accepted" : mutant === "accepted", `mutant ${id} survived: ${mutant}`).toBe(true);
  });

  it.each(ENDORSER_KILLS)("%s: an endorser signs the honest checkpoint the unit replays, and refuses the mutant's", async id => {
    expect(await endorsement("replay"), "control").toBe("signed");
    expect(await endorsement(`mutants/${id}`), `mutant ${id} survived`).toMatch(/deploy state is not what the pinned replay constructor deploys/);
  });

  it.each(Object.entries(CONSTRUCTOR_KILLS))("%s: the constructor refuses a checkpoint of %d targets, and the mutant's constructs it", async (id, count) => {
    expect(await construction("replay", BigInt(count)), "control").toMatch(COUNT_REFUSED);
    expect(await construction(`mutants/${id}`, BigInt(count)), `mutant ${id} survived`).toBe("constructed");
  });

  // The ZKIR leg: the advance circuits' constraints judge each case as the unit's do, and the mutant's judge it the other way.
  it.each(ZKIR_KILLS)("%s at ZKIR: %s", async (id, _label, c) => {
    const expected = c.expected === "accepted" ? "accepted" : "refused";
    expect(await zkJudgment("replay", c), "control").toBe(expected);
    expect(await zkJudgment(`mutants/${id}`, c), `mutant ${id} survived at ZKIR`).toBe(expected === "accepted" ? "refused" : "accepted");
  });
});
