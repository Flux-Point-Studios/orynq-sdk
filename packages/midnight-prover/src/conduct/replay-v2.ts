// The conduct v2 replay (generation orynq:conduct-replay:v2) from its builder's side: the checkpoint a deployment seals,
// the run's salt and zero state, the opening of the v2 mandate whose C2 the checkpoint names, and each traced v2 guard
// event as a typed outcome: a proved action, a proved denial, an unprovable non-membership, or no proof available.
import { randomBytes } from "node:crypto";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, decodeMandate, encodeMandate, snapshotBytes, snapshotConductCursorV2, snapshotList, snapshotRecord,
  type ConductReplayCursorV2, type MandateV2,
} from "@fluxpointstudios/orynq-sdk-conduct";
import {
  classifyV2, mandateCircuitV2Name, mandateClass, mandateOpeningV2, mandateSegments, REPLAY_V2_MANDATES, stateCommitmentV2, stepVerdict, targetChainV2,
} from "../../scripts/conduct/template.mjs";
import { stepOpeningV2Of, stepWitnessFunctions, type StepOpeningV2, type StepStateV2, type StepWitness, type StepWorldV2, type TracedAction } from "./step-opening.js";

/**
 * The replay checkpoint a v2 deployment seals: its mandate's C2, its height and predecessor root in the mandate's chain,
 * the v2 cursor it starts at, and its target roots in order, which the constructor seals as the head of their chain.
 */
export interface ReplayCheckpointV2 {
  readonly identity: Uint8Array;
  readonly height: bigint;
  readonly predecessor: string;
  readonly start: ConductReplayCursorV2;
  readonly targets: readonly Uint8Array[];
}

/** A fresh 32-byte salt for a v2 run's state commitments, from the platform CSPRNG. */
export const newReplaySalt = (): Uint8Array => new Uint8Array(randomBytes(32));

/** The state a v2 run starts at: its salt, window 0, no spend and zero clocks. */
export const zeroStateV2 = (salt: Uint8Array): StepStateV2 => ({ salt: Uint8Array.from(salt), windowIndex: 0n, spent: 0n, lastTimestamp: 0n, lastGuardClock: 0n });

/** The cursor a v2 mandate's first checkpoint starts at: the genesis trace root, sequences 0 and the zero state under `salt`. */
export const genesisCursorV2 = (salt: Uint8Array): ConductReplayCursorV2 => ({
  traceRoot: CONDUCT_GENESIS_CURSOR.traceRoot, nextGuardSequence: 0n, nextTraceSequence: 0n, state: Buffer.from(stateCommitmentV2(zeroStateV2(salt))).toString("hex"),
});

/** The first checkpoint of a v2 mandate's chain, under its C2 `identity`, at the genesis cursor of `salt`, pinning `targets`. */
export const genesisCheckpointV2 = (identity: Uint8Array, salt: Uint8Array, targets: readonly Uint8Array[]): ReplayCheckpointV2 =>
  ({ identity, height: 0n, predecessor: CONDUCT_CHAIN_GENESIS_ROOT, start: genesisCursorV2(salt), targets });

/** A frozen copy of a v2 replay checkpoint, each field read once and checked; it holds at least one target. */
export function snapshotReplayCheckpointV2(source: ReplayCheckpointV2): ReplayCheckpointV2 {
  const fields = snapshotRecord(source, ["identity", "height", "predecessor", "start", "targets"], "Invalid replay checkpoint");
  const targets = snapshotList(fields.targets, "Invalid replay targets").map(target => snapshotBytes(target, "Invalid replay target"));
  if (typeof fields.height !== "bigint" || typeof fields.predecessor !== "string" || targets.length < 1) throw new TypeError("Invalid replay checkpoint");
  return Object.freeze({
    identity: snapshotBytes(fields.identity, "Invalid replay identity"), height: fields.height, predecessor: fields.predecessor,
    start: snapshotConductCursorV2(fields.start as ConductReplayCursorV2), targets: Object.freeze(targets),
  });
}

/** The v2 replay constructor's arguments: the C2 identity, height, predecessor root, start cursor and target chain head. */
export function constructorArgumentsV2(identity: Uint8Array, height: bigint, predecessor: string, start: ConductReplayCursorV2, head: Uint8Array): unknown[] {
  const { traceRoot, state, ...counters } = start;
  return [identity, height, Buffer.from(predecessor, "hex"), { traceRoot: Buffer.from(traceRoot, "hex"), ...counters, state: Buffer.from(state, "hex") }, head];
}

/** The v2 replay constructor's arguments for a snapshotted checkpoint: its target roots sealed as their chain's head. */
export const replayArgumentsV2 = (checkpoint: ReplayCheckpointV2): unknown[] =>
  constructorArgumentsV2(checkpoint.identity, checkpoint.height, checkpoint.predecessor, checkpoint.start, targetChainV2(checkpoint.targets).head);

/** The v2 cursor a replay's ledger holds in its working fields. */
export const replayCursorV2 = (held: Record<string, unknown>): ConductReplayCursorV2 => ({
  traceRoot: Buffer.from(held.latestRoot as Uint8Array).toString("hex"), nextGuardSequence: held.nextSequence as bigint,
  nextTraceSequence: held.nextTraceSequence as bigint, state: Buffer.from(held.state as Uint8Array).toString("hex"),
});

/** The rest of the target chain a step states, and the public bound its guard clock is held under. */
export interface ReplayLinkV2 { readonly rest: Uint8Array; readonly clockBound: bigint }

/** The links of each of `targets` in order: the chain after it, and `clockBound` for every step. */
export const replayLinksV2 = (targets: readonly Uint8Array[], clockBound: bigint): ReplayLinkV2[] =>
  targetChainV2(targets).rests.map(rest => ({ rest, clockBound }));

/** A circuit call: the circuit, its witnesses and its arguments. */
export interface ReplayCallV2 {
  readonly circuit: string;
  readonly witnesses: Readonly<Record<string, StepWitness>>;
  readonly args: readonly unknown[];
}

/**
 * The opening of a v2 mandate in its compiled mandate class: the call of its v2 opening circuit, which discloses C2 and
 * K2 from the mandate's bytes and seals K2 in a replay that names that C2. A mandate whose dimensions no compiled class
 * holds is refused.
 */
export function mandateOpeningV2Of(source: MandateV2): ReplayCallV2 & { readonly statement: { readonly commitment: Uint8Array; readonly atoms: Uint8Array } } {
  const roots = { counterpartyRootV2: Uint8Array.from(source.counterpartyAllowlistRootV2), egressRootV2: Uint8Array.from(source.egressAllowlistRootV2) };
  const { segments, lengths } = mandateSegments(encodeMandate(decodeMandate(encodeMandate(source))));
  const mandateCircuit = mandateClass({ lengths });
  if (!REPLAY_V2_MANDATES.includes(mandateCircuit)) throw new Error(`NO_COMPILED_CLASS: the v2 replay compiles no opening of mandate class ${mandateCircuit}`);
  const circuit = mandateCircuitV2Name(mandateCircuit);
  const { witnesses, statement } = mandateOpeningV2(mandateCircuit, segments, roots);
  const named = Object.fromEntries(Object.entries(witnesses).map(([name, value]) => [name.replace(`${mandateCircuit}_`, `${circuit}_`), value]));
  return { circuit, witnesses: named, args: [statement], statement };
}

/** A traced v2 guard event: its action and trace event, and the rolling root before it. */
export type TracedActionV2 = Omit<TracedAction, "priorSpent">;

/**
 * What a replay can say of one traced v2 guard event:
 * - `proved`: an allowed action, whose step call is ready to prove;
 * - `deny`: a denial the guard recorded with `code` (1, 2, 3, 4 or 6), whose step call is ready to prove;
 * - `unprovable`: a denial for a party on no list (5 or 7); no membership path can show it, and it is no breach;
 * - `unavailable`: no proof can be made here: no compiled class holds the event, its guard clock is not behind the bound
 *   the chain's time must pass, or the replay refused the step (`detail` says which). It is no breach either.
 */
export type ReplayOutcomeV2 =
  | { readonly kind: "proved"; readonly call: ReplayCallV2; readonly opening: StepOpeningV2 }
  | { readonly kind: "deny"; readonly code: 1 | 2 | 3 | 4 | 6; readonly call: ReplayCallV2; readonly opening: StepOpeningV2 }
  | { readonly kind: "unprovable"; readonly reason: "non-membership"; readonly code: 5 | 7 }
  | { readonly kind: "unavailable"; readonly reason: "no-compiled-class" | "chain-time" | "refused"; readonly detail: string };

const TEMPLATE_REFUSAL = /^([A-Z_]+): /;

/**
 * The typed outcome of a traced v2 guard event under the run's state before it and the link the replay's next step
 * takes. Refusals of the template are typed by their code; nothing else is caught.
 */
export function stepOutcomeV2(step: TracedActionV2, world: StepWorldV2, state: StepStateV2, link: ReplayLinkV2): ReplayOutcomeV2 {
  let opening: StepOpeningV2;
  try {
    const verdict = stepVerdict(classifyV2(step.event).kind);
    if (verdict === 5 || verdict === 7) return { kind: "unprovable", reason: "non-membership", code: verdict };
    opening = stepOpeningV2Of(step, world, state);
  } catch (error) {
    const code = error instanceof Error ? TEMPLATE_REFUSAL.exec(error.message)?.[1] : undefined;
    if (code === undefined) throw error;
    return { kind: "unavailable", reason: "no-compiled-class", detail: (error as Error).message };
  }
  if (BigInt(Buffer.from(opening.segments.enforcedAt!).toString("latin1")) > link.clockBound) {
    return { kind: "unavailable", reason: "chain-time", detail: "the guard clock is later than the clock bound" };
  }
  const call = { circuit: opening.circuit, witnesses: opening.witnesses, args: [opening.statement, link] };
  const verdict = Number(opening.statement.verdict);
  return verdict === 0 ? { kind: "proved", call, opening } : { kind: "deny", code: verdict as 1 | 2 | 3 | 4 | 6, call, opening };
}

/** compactc's generated module of the v2 replay, as a step run in JS reads it. */
export interface ReplayModuleV2 {
  readonly Contract: new (witnesses: object) => { readonly circuits: Readonly<Record<string, (context: runtime.CircuitContext<undefined>, ...args: unknown[]) => { context: runtime.CircuitContext<undefined> }>> };
  readonly ledger: (state: never) => Record<string, unknown>;
}

const CHAIN_TIME = /guard clock after (its bound|block time)/;

/**
 * Runs a provable outcome's call against the replay held at `address` in `state` (the contract's state value) at
 * `blockTime`, in the replay's own generated JS. Returns the outcome with the ledger the call leaves, or the replay's
 * refusal typed as `unavailable`: `chain-time` for a guard clock the bound or the block time has not passed, `refused`
 * for every other refusal (a step that does not continue the checkpoint, or a guard sequence at the end of uint64).
 */
export function replayStepV2(
  module: ReplayModuleV2, address: string, state: runtime.StateValue, blockTime: bigint, outcome: ReplayOutcomeV2,
): ReplayOutcomeV2 | (Extract<ReplayOutcomeV2, { call: ReplayCallV2 }> & { readonly after: Record<string, unknown> }) {
  if (outcome.kind === "unprovable" || outcome.kind === "unavailable") return outcome;
  const { call } = outcome;
  const context = runtime.createCircuitContext(address, "00".repeat(32), state, undefined, undefined, undefined, Number(blockTime));
  try {
    const run = new module.Contract(stepWitnessFunctions(call.witnesses)).circuits[call.circuit]!(context, ...call.args);
    return { ...outcome, after: module.ledger(run.context.currentQueryContext.state as never) };
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "CompactError") throw error;
    return { kind: "unavailable", reason: CHAIN_TIME.test(error.message) ? "chain-time" : "refused", detail: error.message };
  }
}
