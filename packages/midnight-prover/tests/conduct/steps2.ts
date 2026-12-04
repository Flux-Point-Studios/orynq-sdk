import { createHash } from "node:crypto";
import {
  actionDigestV2Hex, assetDigestHex, mandateCommitment, processTraceSink, type GuardEvent, type MandateV1, type PaymentAction,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { addSpan, createTrace } from "@fluxpointstudios/orynq-sdk-process-trace";
import { CLASSES, stepActionDigestV2, stepOpeningV2 } from "../../scripts/conduct/template.mjs";
import {
  stepOpeningV2Of, stepWitnessFunctions, type StepOpeningV2, type StepStateV2, type StepWorld, type WitnessRecord,
} from "../../src/conduct/step-opening.js";
import { MAX_U64 } from "./cases.js";
import { loadUnit, prepareCheck, runLedger, type PreparedCheck } from "./harness.js";
import { settle } from "./openings.js";
import { actionOf, FIRST_TRACE_SEQ, STEP_FIXTURE, stepWorld, traceWorld, worldOf, type FixtureCase, type TracedStep } from "./steps.js";

export const STEPS2_UNIT = "steps2";
// Every v2 step test reads the compiled unit, so a missing build fails each of them with the harness's own message.
await loadUnit(STEPS2_UNIT);
/** The ledger cell every v2 step class writes its statement to. */
export const STEP2_CELL = "conductStep2";
/** The public fields of the v2 step statement, in the order the ledger cell holds them. */
export const STEP2_FIELDS = ["prevRollHex", "rollAfter", "atoms", "verdict", "dataSeq", "traceSeq", "stateIn", "stateOut"] as const;

/** The discrimination mutants of the steps2 unit; steps2-mutants.test.ts kills each one. */
export const STEPS2_MUTANTS = [
  "step2_no_recorded_decision", "step2_verdict_unbound", "step2_no_action_digest_link", "step2_no_commitment_link", "step2_window_index_unbound",
  "step2_asset_unchecked", "step2_member_unchecked", "window2_remainder_unchecked", "allowlist2_inactive_level_free", "allowlist2_direction_ignored",
  "open2_no_hash_link", "state2_in_unchecked", "state2_salt_unbound", "state2_out_unadvanced",
];

interface Step2Class { readonly kind: string; readonly lengths: Record<string, number>; readonly depth?: number }
export const STEP2_CLASSES: Readonly<Record<string, Step2Class>> = CLASSES.steps2;

const sha256 = (...parts: Uint8Array[]) => new Uint8Array(parts.reduce((hash, part) => hash.update(part), createHash("sha256")).digest());
const padded = (text: string) => {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(text));
  return out;
};
const le8 = (value: bigint) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return new Uint8Array(bytes);
};

/** The salt of every honest run of these tests. */
export const SALT = sha256(new TextEncoder().encode("conduct steps2 test salt"));
export const initialState = (salt = SALT): StepStateV2 => ({ salt, windowIndex: 0n, spent: 0n, lastTimestamp: 0n, lastGuardClock: 0n });

/**
 * The reference for the v2 state commitment: SHA-256 over the zero-padded domain, the salt and the four counters, each
 * as 8 little-endian bytes.
 */
export const stateReference = (s: StepStateV2): Uint8Array =>
  sha256(padded("orynq:conduct:state:v2"), s.salt, le8(s.windowIndex), le8(s.spent), le8(s.lastTimestamp), le8(s.lastGuardClock));

/**
 * The reference for K2: SHA-256 over the zero-padded v2 atoms domain, the mandate commitment C and the atoms, each uint
 * as 8 little-endian bytes and the asset as its domain-separated v2 digest.
 */
export const atomsReference = (m: MandateV1): Uint8Array => sha256(
  padded("orynq:conduct:mandate-atoms:v2"), mandateCommitment(m), le8(m.validityWindow.notBefore), le8(m.validityWindow.notAfter),
  new Uint8Array(Buffer.from(assetDigestHex(m.spendCap.asset), "hex")), le8(m.spendCap.amount), le8(m.spendCap.windowSeconds),
  Uint8Array.of(Number(m.egressPolicy.mode)), m.counterpartyAllowlistRoot, m.egressPolicy.allowlistRoot,
);

/** The state after a step, by the replay's own rules, computed from the action and the guard's decision. */
export function advancedState(state: StepStateV2, step: TracedStep, world: StepWorld): StepStateV2 {
  const windowIndex = step.action.timestamp / world.mandate.spendCap.windowSeconds;
  const prior = windowIndex === state.windowIndex ? state.spent : 0n;
  const charge = step.verdict === 0 && step.action.kind === "payment" ? step.action.amount : 0n;
  return { salt: state.salt, windowIndex, spent: prior + charge, lastTimestamp: step.action.timestamp, lastGuardClock: step.guardEvent.enforcedAt };
}

/** One traced v2 step with the state the run held before it. */
export interface TracedStepV2 extends TracedStep { readonly state: StepStateV2 }

/** Runs the steps through one real v2 guard into a dedicated process trace, with the state before each step. */
export async function traceWorldV2(world: StepWorld, steps: Parameters<typeof traceWorld>[1], firstTraceSeq = FIRST_TRACE_SEQ, salt = SALT): Promise<TracedStepV2[]> {
  let state = initialState(salt);
  const out: TracedStepV2[] = [];
  for (const step of await traceWorld(world, steps, firstTraceSeq, 2)) {
    out.push({ ...step, state });
    state = advancedState(state, step, world);
  }
  return out;
}

export const runCaseV2 = (c: FixtureCase): Promise<TracedStepV2[]> =>
  traceWorldV2(worldOf(c), c.steps.map(step => ({ action: actionOf(step), ...(step.clock === undefined ? {} : { clock: BigInt(step.clock) }) })));

/** The v2 step opening of a traced step, under the state the run held before it. */
export const openingOf = (step: TracedStepV2, world: StepWorld): StepOpeningV2 => stepOpeningV2Of(step, world, step.state);

/** A world at the top of uint64: a cap of 2^64-1 and a validity window to 2^64-1, one spend window over it. */
export const maxWorld = (): StepWorld => {
  const base = stepWorld({ ...STEP_FIXTURE.mandate, windowSeconds: MAX_U64.toString(), notBefore: "0", notAfter: MAX_U64.toString() });
  return { ...base, mandate: { ...base.mandate, spendCap: { ...base.mandate.spendCap, amount: MAX_U64 } } };
};

/**
 * An allowed payment at guard sequence 2^64-1. No guard log reaches that position, so the event is built by hand; the
 * trace sink validates it with the producer's own snapshot before process-trace hashes it.
 */
export async function maxSequenceStep(world: StepWorld): Promise<TracedStepV2> {
  const action: PaymentAction = { kind: "payment", asset: world.mandate.spendCap.asset, amount: 1n, counterparty: world.counterparties[0]!, timestamp: 5n };
  const guardEvent = {
    type: "orynq.conduct.guard.action.v2", seq: MAX_U64, timestamp: action.timestamp, enforcedAt: action.timestamp,
    mandateCommitment: Buffer.from(mandateCommitment(world.mandate)).toString("hex"), actionDigest: actionDigestV2Hex(action),
    actionKind: "payment", action,
  } as GuardEvent;
  const run = await createTrace({ agentId: "conduct-steps2" });
  run.nextSeq = FIRST_TRACE_SEQ;
  const rollBefore = run.rollingHash;
  const event = await processTraceSink(run, addSpan(run, { name: "guard" }).id, "private")(guardEvent);
  return { action, decision: { allowed: true }, verdict: 0, guardEvent, event, rollBefore, rollAfter: run.rollingHash, priorSpent: 0n, runtimePrior: 0n, state: initialState() };
}

/**
 * The opening with segments or context replaced and everything else re-derived from them as the circuit derives it, so
 * the action digest (unless it is itself replaced), the event hash, the rolling step, K2, the window split and both
 * state commitments hold; `claim` then overrides statement fields.
 */
export function rederivedStep2(
  o: StepOpeningV2, changes: { readonly segments?: Readonly<Record<string, Uint8Array>>; readonly context?: Partial<StepOpeningV2["context"]> },
  claim: Readonly<Record<string, Uint8Array | bigint>> = {},
): StepOpeningV2 {
  const replaced = { ...o.segments, ...changes.segments };
  const segments = changes.segments?.actionDigest === undefined ? { ...replaced, actionDigest: stepActionDigestV2(o.circuit, replaced) as Uint8Array } : replaced;
  const context = { ...o.context, ...changes.context };
  const { witnesses, statement, next } = stepOpeningV2(o.circuit, segments, o.prevRollHex, context);
  return { ...o, segments, context, witnesses, next, statement: { ...statement, ...claim } };
}

export const withClaim2 = (o: StepOpeningV2, claim: Readonly<Record<string, Uint8Array | bigint>>): StepOpeningV2 => ({ ...o, statement: { ...o.statement, ...claim } });

type Presented = Pick<StepOpeningV2, "circuit" | "witnesses" | "statement">;

/** Runs a v2 step through the generated JS of `unit` and returns the statement its ledger write disclosed. */
export async function runStep2({ circuit, witnesses, statement }: Presented, unit = STEPS2_UNIT, record?: WitnessRecord): Promise<unknown> {
  return (await runLedger(unit, circuit, stepWitnessFunctions(witnesses, record), [statement]))[STEP2_CELL];
}

/** "accepted", or the message the generated JS of `unit` refused the v2 step with. */
export const stepOutcome2 = (o: Presented, unit = STEPS2_UNIT): Promise<string> => settle(runStep2(o, unit));

/** Runs a v2 step on the assert-stripped copy of `unit`, ready for its ZKIR `check`. */
export const prepareStep2 = ({ circuit, witnesses, statement }: Presented, unit = STEPS2_UNIT): Promise<PreparedCheck> =>
  prepareCheck(unit, circuit, stepWitnessFunctions(witnesses), [statement]);

/** Checks a v2 step at ZKIR on the assert-stripped copy of `unit` and returns the statement its transcript wrote. */
export const checkStep2 = async (o: Presented, unit = STEPS2_UNIT): Promise<unknown> => (await (await prepareStep2(o, unit)).check())[STEP2_CELL];

/** "accepted", or the message ZKIR `check` refused the v2 step with. */
export const checkOutcome2 = (o: Presented, unit = STEPS2_UNIT): Promise<string> => settle(checkStep2(o, unit));
