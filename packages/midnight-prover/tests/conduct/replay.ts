import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as ledger from "@midnightntwrk/ledger-v8";
import {
  actionDigestHex, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, mandateCommitmentHex, processTraceSink,
  type ConductReplayCursor, type GuardEvent, type PaymentAction,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { addSpan, createTrace } from "@fluxpointstudios/orynq-sdk-process-trace";
import { loadUnit, prepareStatefulCheck } from "./harness.js";
import { stepOpeningOf, stepWitnessFunctions, type StepOpening, type StepWorld } from "./steps.js";

/** The discrimination mutants of the replay unit; replay-mutants.test.ts kills each one. */
export const REPLAY_MUTANTS = [
  "replay_trace_unordered", "replay_clock_unordered", "replay_guard_clock_unordered", "replay_window_unordered", "replay_start_spend_dropped",
  "replay_start_sequence_dropped", "replay_start_trace_floor_dropped", "replay_start_window_dropped", "replay_start_clock_dropped",
  "replay_start_guard_clock_dropped", "replay_start_root_dropped",
];

/**
 * The replay checkpoint a deployment pins: the mandate atoms, its height and predecessor root in the mandate's chain,
 * the cursor it starts at and up to three target roots.
 */
export interface ReplayCheckpoint {
  readonly atoms: Uint8Array;
  readonly height: bigint;
  readonly predecessor: string;
  readonly start: ConductReplayCursor;
  readonly targets: readonly Uint8Array[];
}

/** The first checkpoint of a mandate's chain, at the genesis cursor. */
export const genesisCheckpoint = (atoms: Uint8Array, targets: readonly Uint8Array[]): ReplayCheckpoint =>
  ({ atoms, height: 0n, predecessor: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR, targets });

/** The replay constructor's arguments for `checkpoint`. */
export function replayArguments(checkpoint: ReplayCheckpoint): unknown[] {
  if (checkpoint.targets.length < 1 || checkpoint.targets.length > 3) throw new Error("a replay checkpoint pins one to three target roots");
  const padded = [...checkpoint.targets, ...Array.from({ length: 3 - checkpoint.targets.length }, () => new Uint8Array(32))];
  const { traceRoot, ...counters } = checkpoint.start;
  return [checkpoint.atoms, checkpoint.height, Buffer.from(checkpoint.predecessor, "hex"), { traceRoot: Buffer.from(traceRoot, "hex"), ...counters },
    padded, BigInt(checkpoint.targets.length)];
}

/** The cursor a replay's ledger holds. */
export const replayCursor = (held: Record<string, unknown>): ConductReplayCursor => ({
  traceRoot: Buffer.from(held.latestRoot as Uint8Array).toString("hex"), nextGuardSequence: held.nextSequence as bigint,
  nextTraceSequence: held.nextTraceSequence as bigint, windowIndex: held.windowIndex as bigint, spent: held.spent as bigint,
  lastTimestamp: held.lastTimestamp as bigint, lastGuardClock: held.lastGuardClock as bigint,
});

/**
 * A local Ledger 8 deployment of `checkpoint` from the compiled `unit` (the replay unit or one of its mutants). `zk`
 * checks a step's compiled constraints, with every generated JS assert stripped, against the current state; `js` runs
 * it with every assert live and, when it is accepted, advances the state.
 */
export async function deployReplay(checkpoint: ReplayCheckpoint, first: StepOpening, unit = "replay") {
  const module = await loadUnit(unit);
  const coin = ledger.sampleCoinPublicKey();
  const initial = (new module.Contract(stepWitnessFunctions(first.witnesses)).initialState as (...args: unknown[]) => { currentContractState: { serialize(): Uint8Array } })(
    runtime.createConstructorContext(undefined, coin), ...replayArguments(checkpoint));
  const deployed = ledger.ContractState.deserialize(initial.currentContractState.serialize());
  const address = new ledger.ContractDeploy(deployed).address;
  const ledgerOf = (state: ledger.ContractState) => module.ledger(runtime.StateValue.decode(state.data.state.encode()));
  let state = deployed;
  return {
    address,
    ledger: () => ledgerOf(state),
    js(o: StepOpening, claim = {}) {
      const context = runtime.createCircuitContext(address, coin, runtime.StateValue.decode(state.data.state.encode()), undefined);
      const result = new module.Contract(stepWitnessFunctions(o.witnesses)).circuits[o.circuit]!(context, { ...o.statement, ...claim });
      const next = ledger.ContractState.deserialize(deployed.serialize());
      next.data = new ledger.ChargedState(ledger.StateValue.decode(result.context.currentQueryContext.state.state.encode()));
      state = next;
      return ledgerOf(next);
    },
    async zk(o: StepOpening, claim = {}) {
      return (await prepareStatefulCheck(unit, o.circuit, stepWitnessFunctions(o.witnesses), [{ ...o.statement, ...claim }], state, address, coin)).check();
    },
  };
}
export type ReplayDeployment = Awaited<ReturnType<typeof deployReplay>>;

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
