// The step opening of a traced guard event: the class its bytes fall in, and the witnesses and statement a step
// circuit of that class (and the replay contract built from those classes) takes for it; for a v2 event, also the
// state the step advances to.
import { createHash } from "node:crypto";
import {
  assetDigestHex, checkMandateV2Lists, decodeMandate, encodeMandate, type GuardAction, type MandateV1, type MandateV2,
} from "@fluxpointstudios/orynq-sdk-conduct";
import type { TraceEvent } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  allowlistPath, allowlistPathV2, CLASSES, classify, classifyV2, eventSegments, stepClass, stepClassV2, stepOpening, stepOpeningV2,
} from "../../scripts/conduct/template.mjs";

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
/** The state a v2 step opens and advances: the run's salt and the counters it hides. */
export interface StepStateV2 {
  readonly salt: Uint8Array; readonly windowIndex: bigint; readonly spent: bigint; readonly lastTimestamp: bigint; readonly lastGuardClock: bigint;
}
/** What a v2 step proof takes beside the event bytes: the mandate atoms K2 commits, the membership path and the opened state. */
export interface StepContextV2 {
  readonly atoms: MandateAtoms;
  readonly path?: readonly PathStep[];
  readonly state: StepStateV2;
  readonly commitment?: Uint8Array;
  readonly window?: WindowSplit;
}
export type StepWitness = Uint8Array | MandateAtoms | WindowSplit | StepStateV2 | readonly PathStep[];
export interface StepOpening {
  readonly circuit: string;
  readonly kind: string;
  readonly segments: Readonly<Record<string, Uint8Array>>;
  readonly prevRollHex: string;
  readonly context: StepContext;
  readonly witnesses: Readonly<Record<string, StepWitness>>;
  readonly statement: Readonly<Record<string, Uint8Array | bigint>>;
}

/** A v2 step opening: as a v1 one, with the opened state in its context and the state the step advances to. */
export interface StepOpeningV2 {
  readonly circuit: string;
  readonly kind: string;
  readonly segments: Readonly<Record<string, Uint8Array>>;
  readonly prevRollHex: string;
  readonly context: StepContextV2;
  readonly witnesses: Readonly<Record<string, StepWitness>>;
  readonly statement: Readonly<Record<string, Uint8Array | bigint>>;
  readonly next: StepStateV2;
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

/** A v2 mandate and the allowlists its roots commit, which a v2 step's membership path is walked in. */
export interface StepWorldV2 extends StepWorld {
  readonly mandate: MandateV2;
}

/**
 * The atoms that K2 commits and a v2 step reads, all of them the v2 mandate's own: the asset as its domain-separated v2
 * digest and the mandate's v2 allowlist roots. A world whose lists are not the ones those roots commit is refused, so
 * no path is built in a tree the mandate does not hold.
 */
export function atomsV2Of({ mandate: source, counterparties, egress }: StepWorldV2): MandateAtoms {
  // One read of each field of the caller's mandate; the check and the atoms both use this copy.
  const mandate: MandateV2 = {
    ...decodeMandate(encodeMandate(source)), counterpartyAllowlistRootV2: Uint8Array.from(source.counterpartyAllowlistRootV2),
    egressAllowlistRootV2: Uint8Array.from(source.egressAllowlistRootV2),
  };
  checkMandateV2Lists(mandate, { counterparties, ...(egress === undefined ? {} : { egress }) });
  return {
    ...atomsOf(mandate), assetDigest: new Uint8Array(Buffer.from(assetDigestHex(mandate.spendCap.asset), "hex")),
    counterpartyRoot: mandate.counterpartyAllowlistRootV2, egressRoot: mandate.egressAllowlistRootV2,
  };
}

/** The member whose path a step class of `depth` walks, and the list its root commits; undefined where the class reads no path. */
function membership(depth: number | undefined, action: GuardAction, world: StepWorld): { members: readonly string[]; member: string; depth: number } | undefined {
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
  const walk = membership((CLASSES.steps[circuit] as { depth?: number }).depth, step.action, world);
  const context: StepContext = {
    atoms: atomsOf(world.mandate), priorSpent: step.priorSpent,
    ...(walk === undefined ? {} : { path: allowlistPath(walk.members, walk.member, walk.depth).path }),
  };
  return { circuit, kind: classified.kind, segments, prevRollHex: step.rollBefore, context, ...stepOpening(circuit, segments, step.rollBefore, context) };
}

/**
 * The v2 step opening of a traced v2 guard event under the state its run held before it: its class by `classifyV2` and
 * `stepClassV2`, the v2 atoms of the world and the member's path in the world's v2 tree. A denial 5 or 7 has no
 * class and is refused.
 */
export function stepOpeningV2Of(step: Omit<TracedAction, "priorSpent">, world: StepWorldV2, state: StepStateV2): StepOpeningV2 {
  const classified = classifyV2(step.event);
  const circuit = stepClassV2(classified);
  const segments = eventSegments(classified);
  const walk = membership((CLASSES.steps2[circuit] as { depth?: number }).depth, step.action, world);
  const context: StepContextV2 = {
    atoms: atomsV2Of(world), state, ...(walk === undefined ? {} : { path: allowlistPathV2(walk.members, walk.member, walk.depth).path }),
  };
  return { circuit, kind: classified.kind, segments, prevRollHex: step.rollBefore, context, ...stepOpeningV2(circuit, segments, step.rollBefore, context) };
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
