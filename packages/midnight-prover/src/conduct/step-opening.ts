// The step opening of a traced guard event: the class its bytes fall in, and the witnesses and statement a step
// circuit of that class (and the replay contract built from those classes) takes for it.
import { createHash } from "node:crypto";
import type { GuardAction, MandateV1 } from "@fluxpointstudios/orynq-sdk-conduct";
import type { TraceEvent } from "@fluxpointstudios/orynq-sdk-process-trace";
import { allowlistPath, CLASSES, classify, eventSegments, stepClass, stepOpening } from "../../scripts/conduct/template.mjs";

export interface PathStep { readonly active: boolean; readonly sibRight: boolean; readonly sib: Uint8Array }
export interface MandateAtoms {
  readonly notBefore: bigint; readonly notAfter: bigint; readonly assetDigest: Uint8Array; readonly capAmount: bigint; readonly windowSeconds: bigint;
  readonly egressMode: bigint; readonly counterpartyRoot: Uint8Array; readonly egressRoot: Uint8Array;
}
export interface WindowSplit { readonly q: bigint; readonly r: bigint; readonly rClock: bigint }
/** What a step proof takes beside the event bytes: the mandate atoms K commits, the membership path and the stated prior spend. */
export interface StepContext {
  readonly atoms: MandateAtoms;
  readonly path?: readonly PathStep[];
  readonly priorSpent: bigint;
  readonly commitment?: Uint8Array;
  readonly window?: WindowSplit;
}
export type StepWitness = Uint8Array | MandateAtoms | WindowSplit | readonly PathStep[];
export interface StepOpening {
  readonly circuit: string;
  readonly kind: string;
  readonly segments: Readonly<Record<string, Uint8Array>>;
  readonly prevRollHex: string;
  readonly context: StepContext;
  readonly witnesses: Readonly<Record<string, StepWitness>>;
  readonly statement: Readonly<Record<string, Uint8Array | bigint>>;
}

/** A mandate and the allowlists its roots commit, which a step's membership path is walked in. */
export interface StepWorld {
  readonly mandate: MandateV1;
  readonly counterparties: readonly string[];
  /** Absent under deny-all. */
  readonly egress?: readonly string[];
}

/** One guarded action as a process trace holds it: its trace event, the rolling root before it and the spend before it in its window. */
export interface TracedAction {
  readonly action: GuardAction;
  readonly event: TraceEvent;
  readonly rollBefore: string;
  readonly priorSpent: bigint;
}

const sha256 = (text: string) => new Uint8Array(createHash("sha256").update(text).digest());

/** The atoms of a mandate that K commits and a step reads. */
export function atomsOf(m: MandateV1): MandateAtoms {
  return {
    notBefore: m.validityWindow.notBefore, notAfter: m.validityWindow.notAfter, assetDigest: sha256(m.spendCap.asset), capAmount: m.spendCap.amount,
    windowSeconds: m.spendCap.windowSeconds, egressMode: m.egressPolicy.mode, counterpartyRoot: m.counterpartyAllowlistRoot, egressRoot: m.egressPolicy.allowlistRoot,
  };
}

/** The member whose path a step class walks, and the list its root commits; undefined where the class reads no path. */
function membership(circuit: string, action: GuardAction, world: StepWorld): { members: readonly string[]; member: string; depth: number } | undefined {
  const { depth } = CLASSES.steps[circuit] as { depth?: number };
  if (depth === undefined) return undefined;
  return action.kind === "payment"
    ? { members: world.counterparties, member: action.counterparty, depth }
    : { members: world.egress ?? [], member: action.destination, depth };
}

/**
 * The step opening of a traced guard event: its class by `classify` and `stepClass`, the atoms of the world's mandate,
 * the member's path in the world's list and the given prior spend. A denial 5 or 7 has no class and is refused.
 */
export function stepOpeningOf(step: TracedAction, world: StepWorld): StepOpening {
  const classified = classify(step.event);
  const circuit = stepClass(classified);
  const segments = eventSegments(classified);
  const walk = membership(circuit, step.action, world);
  const context: StepContext = {
    atoms: atomsOf(world.mandate), priorSpent: step.priorSpent,
    ...(walk === undefined ? {} : { path: allowlistPath(walk.members, walk.member, walk.depth).path }),
  };
  return { circuit, kind: classified.kind, segments, prevRollHex: step.rollBefore, context, ...stepOpening(circuit, segments, step.rollBefore, context) };
}

/** The witness names a contract asked for and those a run read, recorded by {@link stepWitnessFunctions}. */
export interface WitnessRecord { readonly requested: Set<string>; readonly read: string[] }

/**
 * The witnesses of one circuit run: a byte segment is a vector of bytes, and any other witness the struct or vector the
 * circuit declares. A witness outside the class, or a second read of one, fails the run.
 */
export function stepWitnessFunctions(witnesses: Readonly<Record<string, StepWitness>>, record?: WitnessRecord): object {
  const read = new Set<string>();
  const own = Object.fromEntries(Object.entries(witnesses).map(([name, value]) => [name, (context: { privateState: unknown }) => {
    if (read.has(name)) throw new Error(`witness ${name} read twice`);
    read.add(name);
    record?.read.push(name);
    return [context.privateState, value instanceof Uint8Array ? Array.from(value, BigInt) : value];
  }]));
  return new Proxy(own, {
    get: (target, name) => {
      if (typeof name === "string") record?.requested.add(name);
      return target[name as string] ?? (() => { throw new Error(`witness ${String(name)} is outside the opened class`); });
    },
  });
}
