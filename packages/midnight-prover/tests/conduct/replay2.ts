import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  actionDigestV2Hex, CONDUCT_GENESIS_CURSOR, mandateCommitment, mandateCommitmentV2, toProcessTraceEvent, type ConductReplayCursorV2, type GuardEvent,
  type MandateV2, type PaymentAction,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { addEvent, addSpan, createTrace } from "@fluxpointstudios/orynq-sdk-process-trace";
import { replayDeployStateV2, type ReplayBuild, type ReplayContract, type ReplayLedger } from "../../src/conduct-replay.js";
import {
  genesisCheckpointV2, mandateOpeningV2Of, replayCursorV2, replayLinksV2, zeroStateV2, type ReplayCallV2, type ReplayCheckpointV2,
} from "../../src/conduct/replay-v2.js";
import { stepOpeningV2Of, type StepOpeningV2, type StepStateV2, type StepWorldV2 } from "../../src/conduct/step-opening.js";
import { mandateCircuitV2Name, REPLAY_V2_MANDATES, REPLAY_V2_STEPS, stateCommitmentV2, stepOpeningV2 } from "../../scripts/conduct/template.mjs";
import { loadUnit, type CheckTimes } from "./harness.js";
import { deployState, type ReplayDeployment } from "./replay.js";
import { MAX_U64 } from "./cases.js";
import { openingOf, runCaseV2, SALT, v2World } from "./steps2.js";
import { STEP_FIXTURE, worldOf } from "./steps.js";

export const REPLAY2_UNIT = "replay2";
// Every compiled unit's run loads the unit first, so a missing build fails with the harness's own message.
await loadUnit(REPLAY2_UNIT);

/** The public bound the honest steps' guard clocks are held under, and the block time the honest steps run at, after it. */
export const BOUND = 1_000n;
export const NOW = 2_000n;
export const AT_NOW: CheckTimes = { prover: NOW, ledger: NOW };

// Committed verifier keys of the on-chain proof contract as stand-ins for the replay2 circuits' own, which exist only in a
// keyed build: deploy states compare key bytes and parse none.
const onchainKey = (name: string) => new Uint8Array(readFileSync(resolve(import.meta.dirname, "../../onchain/managed/keys", `${name}.verifier`)));
export const REPLAY2_CIRCUITS = [...REPLAY_V2_MANDATES.map(mandateCircuitV2Name), ...REPLAY_V2_STEPS];
export const REPLAY2_FIXTURE_KEYS: Readonly<Record<string, Uint8Array>> = Object.fromEntries(REPLAY2_CIRCUITS.map(name => [name, onchainKey("proveRolling1")]));

/** The compiled `unit` (the replay2 unit or one of its mutants) under `keys`, the replay2 stand-ins unless given. */
export const replay2Build = async (unit = REPLAY2_UNIT, verifierKeys: Readonly<Record<string, Uint8Array>> = REPLAY2_FIXTURE_KEYS): Promise<ReplayBuild> =>
  ({ contract: await loadUnit(unit) as unknown as ReplayContract, verifierKeys });

/** A local deployment, on Ledger 8 unless named, of the deploy state `replayDeployStateV2` makes for `checkpoint` from `unit`. */
export async function deployReplay2(checkpoint: ReplayCheckpointV2, unit = REPLAY2_UNIT, ledgerVersion: ReplayLedger = 8): Promise<ReplayDeployment> {
  return deployState(replayDeployStateV2(ledgerVersion, await replay2Build(unit), checkpoint), unit);
}

export const C2 = (mandate: MandateV2) => mandateCommitmentV2(mandate);
/** The call of the v2 mandate opening. */
export const mandateCall = (mandate: MandateV2): ReplayCallV2 => mandateOpeningV2Of(mandate);
/** The calls of `openings` in one checkpoint that pins exactly their roots, each under `bound`. */
export const stepCalls = (openings: readonly StepOpeningV2[], bound = BOUND, targets = openings.map(o => o.statement.rollAfter as Uint8Array)): ReplayCallV2[] =>
  replayLinksV2(targets, bound).map((link, i) => ({ circuit: openings[i]!.circuit, witnesses: openings[i]!.witnesses, args: [openings[i]!.statement, link] }));
export const rollsOf = (openings: readonly StepOpeningV2[]) => openings.map(o => o.statement.rollAfter as Uint8Array);

/** A fixture case as a v2 world and the honest v2 openings of its steps, made once per run. */
const fixtures = new Map<string, Promise<{ world: StepWorldV2; openings: StepOpeningV2[] }>>();
export function fixtureV2(name: string): Promise<{ world: StepWorldV2; openings: StepOpeningV2[] }> {
  if (!fixtures.has(name)) {
    fixtures.set(name, (async () => {
      const c = STEP_FIXTURE.cases.find(entry => entry.name === name)!;
      const steps = await runCaseV2(c);
      return { world: v2World(worldOf(c)), openings: steps.map(step => openingOf(step, worldOf(c))) };
    })());
  }
  return fixtures.get(name)!;
}

/** A payment to the world's first counterparty recorded as guard log entry `seq`, at action time and guard clock `at`. */
export interface HandPayment { readonly seq: bigint; readonly at: bigint; readonly amount: bigint; readonly traceSeq?: number; readonly newTrace?: boolean }

/**
 * The openings of hand-built v2 guard action events for `payments`, appended in order to a process trace from its genesis
 * root, past any trace sink, so the trace can hold what no guard writes: a restarted guard log, a trace sequence that runs
 * backwards, a guard sequence at the top of uint64. Each opens under the state the one before it advanced to, from
 * `state`; `newTrace` starts a fresh trace before the payment.
 */
export async function handPayments(world: StepWorldV2, payments: readonly HandPayment[], state: StepStateV2 = zeroStateV2(SALT)): Promise<StepOpeningV2[]> {
  let run = await createTrace({ agentId: "conduct-replay2" });
  run.nextSeq = 0;
  let span = addSpan(run, { name: "guard" }).id;
  const openings: StepOpeningV2[] = [];
  for (const { seq, at, amount, traceSeq, newTrace } of payments) {
    if (newTrace) {
      run = await createTrace({ agentId: "conduct-replay2" });
      run.nextSeq = 0;
      span = addSpan(run, { name: "guard" }).id;
    }
    if (traceSeq !== undefined) run.nextSeq = traceSeq;
    const action: PaymentAction = { kind: "payment", asset: world.mandate.spendCap.asset, amount, counterparty: world.counterparties[0]!, timestamp: at };
    const guardEvent = {
      type: "orynq.conduct.guard.action.v2", seq, timestamp: at, enforcedAt: at, mandateCommitment: Buffer.from(mandateCommitment(world.mandate)).toString("hex"),
      actionDigest: actionDigestV2Hex(action), actionKind: "payment", action,
    } as GuardEvent;
    const { id: _id, seq: _seq, timestamp: _timestamp, ...fields } = toProcessTraceEvent(guardEvent, { id: "-", seq: 0, timestamp: "-", visibility: "private" });
    const rollBefore = run.rollingHash;
    const event = await addEvent(run, span, fields);
    const opening = stepOpeningV2Of({ action, event, rollBefore }, world, state);
    openings.push(opening);
    state = opening.next;
  }
  return openings;
}

/** `o` re-derived with prevRollHex as `prevRollHex`, under the same state: the rolling step moves with it. */
export const withPrevRoll = (o: StepOpeningV2, prevRollHex: string): StepOpeningV2 => {
  const { witnesses, statement, next } = stepOpeningV2(o.circuit, o.segments, prevRollHex, o.context);
  return { ...o, prevRollHex, witnesses, statement, next };
};
/** `o` re-derived under `state`: its stateIn, stateOut and state witness move with it. */
export const withState = (o: StepOpeningV2, state: StepStateV2): StepOpeningV2 => {
  const { witnesses, statement, next } = stepOpeningV2(o.circuit, o.segments, o.prevRollHex, { ...o.context, state });
  return { ...o, context: { ...o.context, state }, witnesses, statement, next };
};

/** A replay poised before its last call: the deployment, with every earlier call accepted in JS, the call and its block times. */
export interface Poised2 { readonly deployment: ReplayDeployment; readonly last: ReplayCallV2; readonly times: CheckTimes }

/** The deployment of `checkpoint` from `unit` with `before` applied in JS at NOW, poised before `last`. */
export async function poised(unit: string, checkpoint: ReplayCheckpointV2, before: readonly ReplayCallV2[], last: ReplayCallV2, times = AT_NOW): Promise<Poised2> {
  const deployment = await deployReplay2(checkpoint, unit);
  for (const call of before) deployment.call(call, NOW);
  return { deployment, last, times };
}

/** A genesis checkpoint of `world` pinning `targets`, sealed under `identity` (the world's C2 unless named). */
export const genesisOf = (world: StepWorldV2, targets: readonly Uint8Array[], identity = C2(world.mandate)) => genesisCheckpointV2(identity, SALT, targets);

/**
 * The first `split` openings replayed in a genesis checkpoint; the rest open a height-1 checkpoint at its end cursor (or
 * at `start` of it), poised before its last call.
 */
export async function acrossCheckpoints(unit: string, world: StepWorldV2, openings: readonly StepOpeningV2[], split: number,
  start: (end: ConductReplayCursorV2) => ConductReplayCursorV2 = end => end, times = AT_NOW): Promise<Poised2> {
  const head = openings.slice(0, split);
  const first = await deployReplay2(genesisOf(world, rollsOf(head)), unit);
  first.call(mandateCall(world.mandate), NOW);
  for (const call of stepCalls(head)) first.call(call, NOW);
  const tail = openings.slice(split);
  const checkpoint: ReplayCheckpointV2 = { identity: C2(world.mandate), height: 1n, predecessor: "ee".repeat(32), start: start(replayCursorV2(first.ledger())), targets: rollsOf(tail) };
  const calls = stepCalls(tail);
  return poised(unit, checkpoint, [mandateCall(world.mandate), ...calls.slice(0, -1)], calls.at(-1)!, times);
}

/** One checkpoint of `world` replaying `openings` from the genesis cursor, poised before its last step. */
export async function inOneCheckpoint(unit: string, world: StepWorldV2, openings: readonly StepOpeningV2[], times = AT_NOW): Promise<Poised2> {
  const calls = stepCalls(openings);
  return poised(unit, genesisOf(world, rollsOf(openings)), [mandateCall(world.mandate), ...calls.slice(0, -1)], calls.at(-1)!, times);
}

export interface Judged2 {
  /** The replay2 mutants this case's judgment kills. */
  readonly kills: readonly string[];
  /** The refusal the replay2 unit gives the last call, or "accepted". */
  readonly expected: RegExp | "accepted";
  poise(unit: string): Promise<Poised2>;
}

const capExact = () => fixtureV2("cap-exact");
const cumulative = () => fixtureV2("cumulative");
// A second v2 mandate under the same C: the cap-exact mandate with another counterparty v2 root.
const sharingC = (mandate: MandateV2): MandateV2 => ({ ...mandate, counterpartyAllowlistRootV2: Uint8Array.from(mandate.counterpartyAllowlistRootV2, (b, i) => (i === 0 ? b ^ 1 : b)) });
// A state whose only non-zero counter, a guard clock before the step's, changes no verdict.
const nonzero = (): StepStateV2 => ({ ...zeroStateV2(SALT), lastGuardClock: 1n });
const nonzeroStart = (): ConductReplayCursorV2 =>
  ({ traceRoot: CONDUCT_GENESIS_CURSOR.traceRoot, nextGuardSequence: 0n, nextTraceSequence: 0n, state: Buffer.from(stateCommitmentV2(nonzero())).toString("hex") });
const pay = (seq: bigint, at: bigint, amount: bigint, extra: Partial<HandPayment> = {}): HandPayment => ({ seq, at, amount, ...extra });

/** Each call sequence a replay must refuse or accept, with how the replay2 unit judges its last call. */
export const REPLAY2_CASES: Readonly<Record<string, Judged2>> = {
  "an honest chain of two approvals and a denial 4 in one window": {
    kills: ["replay2_root_not_advanced", "replay2_sequence_not_advanced", "replay2_remaining_not_advanced", "replay2_start_state_dropped",
      "replay2_remaining_start_dropped", "replay2_complete_never"],
    expected: "accepted",
    poise: async unit => {
      const { world, openings } = await cumulative();
      return inOneCheckpoint(unit, world, openings);
    },
  },
  "an honest split chain: its height-1 checkpoint continues at the predecessor's end cursor": {
    kills: ["replay2_start_root_dropped", "replay2_trace_floor_not_advanced"],
    expected: "accepted",
    poise: async unit => {
      const { world, openings } = await cumulative();
      return acrossCheckpoints(unit, world, openings, 1);
    },
  },
  "a step whose stateIn is the start state, after a step moved the state: a fork from one stateIn": {
    kills: ["replay2_state_unlinked"], expected: /state does not continue the replay/,
    poise: async unit => {
      const { world, openings } = await cumulative();
      const forked = withState(openings[1]!, zeroStateV2(SALT));
      return inOneCheckpoint(unit, world, [openings[0]!, forked]);
    },
  },
  "a chain's first step opened at a non-zero state": {
    kills: ["replay2_start_state_unchecked"], expected: /start state not zero/,
    poise: async unit => {
      const { world, openings } = await capExact();
      const first = withState(openings[0]!, nonzero());
      return poised(unit, { ...genesisOf(world, rollsOf([first])), start: nonzeroStart() }, [mandateCall(world.mandate)], stepCalls([first])[0]!);
    },
  },
  // Its one step is an approval, which moves the state, so its stateOut differs from its stateIn.
  "a height-1 checkpoint's first step at its non-zero start state": {
    kills: ["replay2_state_not_advanced"], expected: "accepted",
    poise: async unit => {
      const { world, openings } = await capExact();
      const first = withState(openings[0]!, nonzero());
      return poised(unit, { ...genesisOf(world, rollsOf([first])), height: 1n, predecessor: "ee".repeat(32), start: nonzeroStart() }, [mandateCall(world.mandate)], stepCalls([first])[0]!);
    },
  },
  "a restarted guard log's sequence 0 after the predecessor's sequence 0": {
    kills: ["replay2_sequence_unchecked", "replay2_start_sequence_dropped"], expected: /noncontiguous guard sequence/,
    poise: async unit => {
      const { world } = await capExact();
      return acrossCheckpoints(unit, world, await handPayments(world, [pay(0n, 2n, 1n), pay(0n, 3n, 1n)]), 1);
    },
  },
  "a trace sequence below the last one": {
    kills: ["replay2_trace_unordered"], expected: /trace sequence must advance/,
    poise: async unit => {
      const { world } = await capExact();
      return inOneCheckpoint(unit, world, await handPayments(world, [pay(0n, 2n, 1n, { traceSeq: 5 }), pay(1n, 3n, 1n, { traceSeq: 2 })]));
    },
  },
  "a trace sequence below the predecessor's last one": {
    kills: ["replay2_start_trace_floor_dropped"], expected: /trace sequence must advance/,
    poise: async unit => {
      const { world } = await capExact();
      return acrossCheckpoints(unit, world, await handPayments(world, [pay(0n, 2n, 1n, { traceSeq: 5 }), pay(1n, 3n, 1n, { traceSeq: 2 })]), 1);
    },
  },
  "a new trace at a checkpoint boundary, its first event at the guard log's head": {
    kills: [], expected: "accepted",
    poise: async unit => {
      const { world } = await capExact();
      const openings = await handPayments(world, [pay(0n, 2n, 1n), pay(1n, 3n, 1n, { newTrace: true })]);
      return acrossCheckpoints(unit, world, openings, 1, end => ({ ...end, traceRoot: CONDUCT_GENESIS_CURSOR.traceRoot, nextTraceSequence: 0n }));
    },
  },
  "a new trace at a checkpoint boundary whose first event is not at the guard log's head": {
    kills: [], expected: /noncontiguous guard sequence/,
    poise: async unit => {
      const { world } = await capExact();
      const openings = await handPayments(world, [pay(0n, 2n, 1n), pay(5n, 3n, 1n, { newTrace: true })]);
      return acrossCheckpoints(unit, world, openings, 1, end => ({ ...end, traceRoot: CONDUCT_GENESIS_CURSOR.traceRoot, nextTraceSequence: 0n }));
    },
  },
  "a step from a root other than the start cursor's": {
    kills: ["replay2_prev_root_unchecked"], expected: /hex opening/,
    poise: async unit => {
      const { world, openings } = await cumulative();
      return acrossCheckpoints(unit, world, openings, 2, end => ({ ...end, traceRoot: "ee".repeat(32) }));
    },
  },
  "the predecessor's rolling root spelled in uppercase hex": {
    kills: ["replay2_prev_root_unchecked"], expected: /noncanonical hex/,
    poise: async unit => {
      const { world, openings } = await capExact();
      const upper = withPrevRoll(openings[0]!, openings[0]!.prevRollHex.toUpperCase());
      return inOneCheckpoint(unit, world, [upper]);
    },
  },
  "a genuine step under the K2 of another mandate's atoms": {
    kills: ["replay2_atoms_unchecked"], expected: /mandate atoms do not match checkpoint/,
    poise: async unit => {
      const { world, openings } = await capExact();
      const o = openings[0]!;
      const { witnesses, statement, next } = stepOpeningV2(o.circuit, o.segments, o.prevRollHex, { ...o.context, atoms: { ...o.context.atoms, capAmount: 23n } });
      return inOneCheckpoint(unit, world, [{ ...o, witnesses, statement, next }]);
    },
  },
  "a step before the mandate is opened": {
    kills: [], expected: /mandate atoms do not match checkpoint/,
    poise: async unit => {
      const { world, openings } = await capExact();
      return poised(unit, genesisOf(world, rollsOf(openings)), [], stepCalls(openings)[0]!);
    },
  },
  "the opening of a mandate other than the one whose C2 the checkpoint seals": {
    kills: ["replay2_mandate_unchecked"], expected: /mandate does not match checkpoint/,
    poise: async unit => {
      const { world, openings } = await capExact();
      const other = (await fixtureV2("exceed by one")).world;
      return poised(unit, genesisOf(world, rollsOf(openings)), [], mandateCall(other.mandate));
    },
  },
  // A replay anchored on C would hold this checkpoint: the opening states C as the mandate's identity.
  "a checkpoint sealed under C, opened as C with a second mandate that shares C but carries other v2 roots": {
    kills: ["replay2_anchor_c"], expected: /mandate v2 commitment opening/,
    poise: async unit => {
      const { world, openings } = await capExact();
      const c = mandateCommitment(world.mandate);
      const opening = mandateCall(sharingC(world.mandate));
      const [statement] = opening.args as [{ commitment: Uint8Array; atoms: Uint8Array }];
      return poised(unit, genesisOf(world, rollsOf(openings), c), [], { ...opening, args: [{ ...statement, commitment: c }] });
    },
  },
  "a genuine step toward another target root": {
    kills: ["replay2_root_unchecked"], expected: /checkpoint target root mismatch/,
    poise: async unit => {
      const { world, openings } = await capExact();
      return poised(unit, genesisOf(world, [new Uint8Array(32).fill(7)]), [mandateCall(world.mandate)], stepCalls(openings, BOUND, [new Uint8Array(32).fill(7)])[0]!);
    },
  },
  "a step past the checkpoint's last target": {
    kills: [], expected: /checkpoint target root mismatch/,
    poise: async unit => {
      const { world, openings } = await cumulative();
      const [first] = stepCalls(openings.slice(0, 1));
      return poised(unit, genesisOf(world, rollsOf(openings.slice(0, 1))), [mandateCall(world.mandate), first!], stepCalls(openings)[1]!);
    },
  },
  "a guard clock after the step's bound": {
    kills: ["replay2_clock_bound_unchecked"], expected: /guard clock after its bound/,
    poise: async unit => {
      const { world, openings } = await capExact();
      return poised(unit, genesisOf(world, rollsOf(openings)), [mandateCall(world.mandate)], stepCalls(openings, 1n)[0]!);
    },
  },
  "a stale chain time: a block time before the step's bound": {
    kills: ["replay2_freshness_dropped"], expected: /guard clock after block time/,
    poise: async unit => {
      const { world, openings } = await capExact();
      return poised(unit, genesisOf(world, rollsOf(openings)), [mandateCall(world.mandate)], stepCalls(openings)[0]!, { prover: BOUND - 1n, ledger: BOUND - 1n });
    },
  },
  "a guard sequence at 2^64-1, whose successor overflows the replay's uint64": {
    kills: [], expected: /cast from Field or Uint value to smaller Uint value failed/,
    poise: async unit => {
      const { world } = await capExact();
      const openings = await handPayments(world, [pay(MAX_U64, 2n, 1n)]);
      const start = { ...genesisOf(world, []).start, nextGuardSequence: MAX_U64 };
      return poised(unit, { ...genesisOf(world, rollsOf(openings)), height: 1n, predecessor: "ee".repeat(32), start }, [mandateCall(world.mandate)], stepCalls(openings)[0]!);
    },
  },
};

/** The replay2 mutants that change no judgment. */
export const REPLAY2_EQUIVALENT_MUTANTS: readonly string[] = [];
/** The constructor's refusal of a checkpoint with no target. */
export const EMPTY_REFUSED = /checkpoint holds no target/;
/** The replay2 mutants whose kill is the constructor's or an endorser's judgment, apart from REPLAY2_CASES. */
export const REPLAY2_CONSTRUCTOR_KILLS = ["replay2_targets_empty"];
export const REPLAY2_ENDORSER_KILLS = ["replay2_sealed_start_dropped"];
/** Every replay2 mutant; replay2-mutants.test.ts kills each one but the equivalent ones. */
export const REPLAY2_MUTANTS = [...new Set([...Object.values(REPLAY2_CASES).flatMap(c => c.kills), ...REPLAY2_CONSTRUCTOR_KILLS, ...REPLAY2_ENDORSER_KILLS, ...REPLAY2_EQUIVALENT_MUTANTS])];
