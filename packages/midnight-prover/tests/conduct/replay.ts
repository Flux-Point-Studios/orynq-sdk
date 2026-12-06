import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L8 from "@midnightntwrk/ledger-v8";
import * as L9 from "@midnightntwrk/ledger-v9";
import {
  actionDigestHex, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, mandateCommitmentHex, processTraceSink, type GuardEvent, type PaymentAction,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { replayDeployState, type ReplayBuild, type ReplayCheckpoint, type ReplayContract, type ReplayLedger } from "../../src/conduct-replay.js";
import { addSpan, createTrace } from "@fluxpointstudios/orynq-sdk-process-trace";
import { loadUnit, prepareStatefulCheck, type CheckTimes, type UnitModule } from "./harness.js";
import type { ReplayCallV2 } from "../../src/conduct/replay-v2.js";
import { stepOpeningOf, stepWitnessFunctions, type StepOpening, type StepWorld } from "../../src/conduct/step-opening.js";

/**
 * The replay mutants that change only the shape of the transcript, never a judgment or a ledger write; replay-mutants.test.ts
 * requires each to survive every case, so no kill rests on shape alone.
 */
export const REPLAY_EQUIVALENT_MUTANTS = ["replay_complete_bound_equivalent"];

/** The mutants of the replay unit; replay-mutants.test.ts kills each one but the equivalent ones. */
export const REPLAY_MUTANTS = [
  "replay_trace_unordered", "replay_clock_unordered", "replay_guard_clock_unordered", "replay_window_unordered", "replay_start_spend_dropped",
  "replay_start_sequence_dropped", "replay_start_trace_floor_dropped", "replay_start_window_dropped", "replay_start_clock_dropped",
  "replay_start_guard_clock_dropped", "replay_start_root_dropped", "replay_sealed_start_dropped", "replay_count_empty", "replay_count_unbounded",
  "replay_complete_unchecked", "replay_sequence_unchecked", "replay_mandate_unchecked", "replay_prev_root_unchecked", "replay_root_unchecked",
  "replay_window_reset_always", "replay_window_reset_never", "replay_prior_spend_unchecked", "replay_charge_on_denial", "replay_charge_dropped",
  ...REPLAY_EQUIVALENT_MUTANTS,
];

// Committed verifier keys of the on-chain proof contract, attached to the replay's operations as stand-ins: deploy
// states compare key bytes and parse none, and the replay's own keys exist only in a keyed build.
const onchainKey = (name: string) => new Uint8Array(readFileSync(resolve(import.meta.dirname, "../../onchain/managed/keys", `${name}.verifier`)));
export const REPLAY_FIXTURE_KEYS: Readonly<Record<string, Uint8Array>> = { st_ea: onchainKey("proveRolling1"), st_pa: onchainKey("proveRolling1"), st_pd4: onchainKey("proveRolling1") };
export const OTHER_VERIFIER_KEY = onchainKey("proveCapability");

/** The compiled `unit` (the replay unit or one of its mutants) under the fixture verifier keys. */
export const replayBuild = async (unit = "replay"): Promise<ReplayBuild> => ({ contract: await loadUnit(unit) as unknown as ReplayContract, verifierKeys: REPLAY_FIXTURE_KEYS });

const LEDGERS = { 8: L8 as unknown as typeof L9, 9: L9 } as const;
const ledgerOfState = (state: L8.ContractState | L9.ContractState): typeof L9 => (state instanceof L8.ContractState ? LEDGERS[8] : LEDGERS[9]);
// A deploy needs no proof; a provider that is asked for one fails the test.
const NO_PROOFS = { check: async () => { throw new Error("a deploy needs no proof"); }, prove: async () => { throw new Error("a deploy needs no proof"); }, lookupKey: async () => undefined };

/**
 * A local deployment of `state` (a Ledger 8 or Ledger 9 contract state) whose steps run the compiled `unit`. It holds
 * the finalized deploy transaction an endorser reads; `contractState` is the state at its address now. `zk` checks a
 * step's compiled constraints, with every generated JS assert stripped, against the current state; `js` runs it with
 * every assert live and, when it is accepted, advances the state.
 */
export async function deployState(state: L8.ContractState | L9.ContractState, unit = "replay") {
  const lib = ledgerOfState(state);
  const ledgerVersion: ReplayLedger = lib === LEDGERS[8] ? 8 : 9;
  const module = await loadUnit(unit);
  const coin = L8.sampleCoinPublicKey();
  const deploy = new lib.ContractDeploy(state as L9.ContractState);
  const address = String(deploy.address);
  const unproven = lib.Transaction.fromParts("undeployed", undefined, undefined, lib.Intent.new(new Date(Date.now() + 600_000)).addDeploy(deploy));
  const deployTransaction = (await unproven.prove(NO_PROOFS as never, lib.CostModel.initialCostModel())).bind().serialize();
  const ledgerOf = (current: L9.ContractState) => module.ledger(runtime.StateValue.decode(current.data.state.encode() as never));
  let current = lib.ContractState.deserialize(state.serialize());
  // Runs a circuit call in the unit's JS with every assert live at block time `time` and, when it is accepted, advances the state.
  const call = ({ circuit, witnesses, args }: ReplayCallV2, time?: bigint) => {
    const context = runtime.createCircuitContext(address, coin, runtime.StateValue.decode(current.data.state.encode() as never), undefined,
      undefined, undefined, time === undefined ? undefined : Number(time));
    const result = new module.Contract(stepWitnessFunctions(witnesses)).circuits[circuit]!(context, ...args);
    const next = lib.ContractState.deserialize(current.serialize());
    next.data = new lib.ChargedState(lib.StateValue.decode(result.context.currentQueryContext.state.state.encode() as never));
    current = next;
    return ledgerOf(next);
  };
  // `prover`, the deployment's unit unless named, writes the call's transcript and its own ZKIR checks it.
  const zkCall = async ({ circuit, witnesses, args }: ReplayCallV2, times?: CheckTimes, prover = unit) => {
    const asLedger8 = new L8.ContractState();
    asLedger8.data = new L8.ChargedState(L8.StateValue.decode(current.data.state.encode() as never));
    return (await prepareStatefulCheck(prover, circuit, stepWitnessFunctions(witnesses), args, asLedger8, address, coin, times)).check();
  };
  const v1Call = (o: StepOpening, claim = {}): ReplayCallV2 => ({ circuit: o.circuit, witnesses: o.witnesses, args: [{ ...o.statement, ...claim }] });
  return {
    address, ledgerVersion, deployTransaction, call, zkCall,
    ledger: () => ledgerOf(current),
    contractState: () => current.serialize(),
    js: (o: StepOpening, claim = {}) => call(v1Call(o, claim)),
    zk: (o: StepOpening, claim = {}, prover = unit) => zkCall(v1Call(o, claim), undefined, prover),
  };
}
export type ReplayDeployment = Awaited<ReturnType<typeof deployState>>;

/**
 * The ledger state `unit`'s constructor writes when called directly for a genesis checkpoint of `atoms` that pins `roots`
 * behind a size of `count`, on `ledgerVersion`. replayDeployState refuses any size but its number of targets before the
 * constructor runs.
 */
export async function constructedReplay(ledgerVersion: ReplayLedger, unit: string, atoms: Uint8Array, roots: readonly Uint8Array[], count: bigint): Promise<L9.ContractState> {
  const { Contract } = await loadUnit(unit) as unknown as ReplayContract;
  const { traceRoot, ...counters } = CONDUCT_GENESIS_CURSOR;
  const constructed = new Contract(stepWitnessFunctions({})).initialState(runtime.createConstructorContext(undefined, "00".repeat(32)), atoms, 0n,
    Buffer.from(CONDUCT_CHAIN_GENESIS_ROOT, "hex"), { traceRoot: Buffer.from(traceRoot, "hex"), ...counters }, roots, count);
  const lib = LEDGERS[ledgerVersion];
  const state = new lib.ContractState();
  state.data = new lib.ChargedState(lib.StateValue.decode(constructed.currentContractState.data.state.encode() as never));
  return state;
}

/** A local deployment, on Ledger 8 unless named, of the deploy state `replayDeployState` makes for `checkpoint` from `unit`. */
export async function deployReplay(checkpoint: ReplayCheckpoint, unit = "replay", ledgerVersion: ReplayLedger = 8): Promise<ReplayDeployment> {
  return deployState(replayDeployState(ledgerVersion, await replayBuild(unit), checkpoint), unit);
}

/**
 * `state` with the ledger cells of `names` copied from `donor`, another state of the replay contract: a deploy state no
 * constructor makes. A field's cell is the one cell whose copy moves that field's reading.
 */
export function withFieldsOf<S extends L8.ContractState | L9.ContractState>(module: UnitModule, state: S, donor: S, names: readonly string[]): S {
  const decode = (s: S) => runtime.StateValue.decode(s.data.state.encode() as never);
  const replaced = (root: runtime.StateValue, at: readonly [number, number], cell: runtime.StateValue) => {
    let out = runtime.StateValue.newArray();
    for (const [i, value] of root.asArray()!.entries()) {
      if (i !== at[0]) out = out.arrayPush(value);
      else {
        let inner = runtime.StateValue.newArray();
        for (const [j, field] of value.asArray()!.entries()) inner = inner.arrayPush(j === at[1] ? cell : field);
        out = out.arrayPush(inner);
      }
    }
    return out;
  };
  const from = decode(donor);
  const cells = (root: runtime.StateValue) => root.asArray()!.flatMap((value, i) => (value.asArray() ?? []).map((cell, j) => [[i, j] as const, cell] as const));
  let root = decode(state);
  for (const name of names) {
    const wanted = module.ledger(from)[name];
    if (isDeepStrictEqual(module.ledger(root)[name], wanted)) throw new Error(`the donor holds the same ${name}`);
    const hits = cells(from).filter(([at, cell]) => isDeepStrictEqual(module.ledger(replaced(root, at, cell))[name], wanted));
    if (hits.length !== 1) throw new Error(`no single cell holds ${name}`);
    root = replaced(root, hits[0]![0], hits[0]![1]);
  }
  const lib = ledgerOfState(state);
  const forged = lib.ContractState.deserialize(state.serialize());
  forged.data = new lib.ChargedState(lib.StateValue.decode(root.encode() as never));
  return forged as S;
}

/** A payment to "acme" in USD recorded as guard log entry `seq`, with the spend its opening states before it. */
export interface RecordedPayment {
  readonly seq: bigint;
  readonly at: bigint;
  readonly amount: bigint;
  readonly priorSpent: bigint;
  /** The guard clock; the action time where absent. */
  readonly enforcedAt?: bigint;
  /** Resets the trace's next sequence before the payment. */
  readonly traceSeq?: number;
}

/**
 * The openings of hand-built guard events for `payments`, traced in order into one fresh process trace from its genesis
 * root, from trace sequence 0. A guard event carries no prior spend and records an approval whatever a guard would
 * decide, so a sequence can hold what a real guard never writes: a restarted log, an approval over the cap, a clock or a
 * trace sequence that runs backwards.
 */
export async function tracedPayments(world: StepWorld, payments: readonly RecordedPayment[]): Promise<StepOpening[]> {
  const run = await createTrace({ agentId: "conduct-replay" });
  run.nextSeq = 0;
  const span = addSpan(run, { name: "guard" }).id;
  const openings: StepOpening[] = [];
  for (const { seq, at, amount, priorSpent, enforcedAt = at, traceSeq } of payments) {
    if (traceSeq !== undefined) run.nextSeq = traceSeq;
    const action: PaymentAction = { kind: "payment", asset: "USD", amount, counterparty: "acme", timestamp: at };
    const guardEvent: GuardEvent = {
      type: "orynq.conduct.guard.action.v1", seq, timestamp: at, enforcedAt, mandateCommitment: mandateCommitmentHex(world.mandate),
      actionDigest: actionDigestHex(action), actionKind: "payment", action,
    };
    const rollBefore = run.rollingHash;
    const event = await processTraceSink(run, span, "private")(guardEvent);
    openings.push(stepOpeningOf({ action, event, rollBefore, priorSpent }, world));
  }
  return openings;
}
