/**
 * Every guard event kind of a template, v1 unless another is given, as its canonical segments: `{c}` constants and
 * `{v, lex, max?, nonzero?}` values.
 * @param {typeof TEMPLATE} [template]
 * @returns {Record<string, Segment[]>}
 */
export function expandKinds(template?: typeof TEMPLATE): Record<string, Segment[]>;
/**
 * The compiled opening circuit for a classified event.
 * @param {ClassifiedEvent} classified
 * @returns {string}
 */
export function eventClass({ kind, lengths }: ClassifiedEvent): string;
/**
 * The witnesses and statement that open `segments` in the event class `circuit` after the rolling hash `prevRollHex`.
 * The segments may hold any bytes: the hash chain and statement are derived from them as the circuit derives them.
 * @param {string} circuit
 * @param {Readonly<Record<string, Uint8Array>>} segments
 * @param {string} prevRollHex
 * @returns {{ witnesses: Record<string, Uint8Array>, statement: Record<string, Uint8Array | bigint> }}
 */
export function eventOpening(circuit: string, segments: Readonly<Record<string, Uint8Array>>, prevRollHex: string): {
    witnesses: Record<string, Uint8Array>;
    statement: Record<string, Uint8Array | bigint>;
};
/**
 * The class dimensions and the witness segments of a mandate's CBOR, read by its fixed layout alone. Throws
 * `MANDATE_LAYOUT: <reason>` for bytes the layout cannot express; the circuits enforce the schema's value rules.
 * @param {Uint8Array} cbor
 * @returns {ClassifiedMandate}
 */
export function mandateSegments(cbor: Uint8Array): ClassifiedMandate;
/**
 * The compiled mandate opening circuit for a classified mandate.
 * @param {Pick<ClassifiedMandate, "lengths">} classified
 * @returns {string}
 */
export function mandateClass({ lengths }: Pick<ClassifiedMandate, "lengths">): string;
/**
 * The witnesses and statement that open `segments` in the mandate class `circuit`: C over the CBOR the segments render
 * to, and K over C and the atoms read from them as the circuit reads them.
 * @param {string} circuit
 * @param {Readonly<Record<string, Uint8Array>>} segments
 * @returns {{ witnesses: Record<string, Uint8Array>, statement: { commitment: Uint8Array, atoms: Uint8Array }, atoms: Record<string, Uint8Array | bigint> }}
 */
export function mandateOpening(circuit: string, segments: Readonly<Record<string, Uint8Array>>): {
    witnesses: Record<string, Uint8Array>;
    statement: {
        commitment: Uint8Array;
        atoms: Uint8Array;
    };
    atoms: Record<string, Uint8Array | bigint>;
};
/**
 * The Compact source of the opening circuits of every class in classes.json, and the pure probes of the gadgets.
 * @returns {string}
 */
export function emitOpenings(): string;
/**
 * The compiled step circuit for a classified event. A denial for a party on no list has none: non-membership is not
 * provable, so it is refused, never approximated.
 * @param {ClassifiedEvent} classified
 * @returns {string}
 */
export function stepClass({ kind, values, lengths }: ClassifiedEvent): string;
/**
 * The witnesses and statement that open `segments` as a step of the class `circuit` after the rolling hash
 * `prevRollHex`, under the mandate atoms, membership path and prior spend of `context`. The segments may hold any
 * bytes: the hash chain, K, the window split and the statement are derived from them as the circuit derives them, and
 * a value outside uint64 is stated as 0.
 * @param {string} circuit
 * @param {Readonly<Record<string, Uint8Array>>} segments
 * @param {string} prevRollHex
 * @param {{ atoms: StepAtoms, path?: readonly PathLevel[], priorSpent: bigint, commitment?: Uint8Array, window?: StepWindow }} context
 * @returns {{ witnesses: Record<string, Uint8Array | StepAtoms | StepWindow | readonly PathLevel[]>, statement: Record<string, Uint8Array | bigint> }}
 */
export function stepOpening(circuit: string, segments: Readonly<Record<string, Uint8Array>>, prevRollHex: string, context: {
    atoms: StepAtoms;
    path?: readonly PathLevel[];
    priorSpent: bigint;
    commitment?: Uint8Array;
    window?: StepWindow;
}): {
    witnesses: Record<string, Uint8Array | StepAtoms | StepWindow | readonly PathLevel[]>;
    statement: Record<string, Uint8Array | bigint>;
};
/**
 * The Compact source of the step circuits of every class in classes.json, and the pure probes of their gadgets.
 * @returns {string}
 */
export function emitSteps(): string;
/** A bounded, stateful generation that reuses the existing canonical opening and verdict code. */
export function emitReplayV1(): string;
/**
 * The compiled v2 step circuit for a classified v2 event. A denial for a party on no list has none.
 * @param {Pick<ClassifiedEvent, "kind" | "lengths">} classified
 * @returns {string}
 */
export function stepClassV2({ kind, lengths }: Pick<ClassifiedEvent, "kind" | "lengths">): string;
/**
 * The lowercase hex of the v2 action digest a v2 step class recomputes from the event's own values: SHA-256 over the
 * zero-padded domain, the kind byte, the asset digest (32 zero bytes for egress), the amount (0 for egress), the party
 * leaf and the action time, each uint as 8 little-endian bytes. A value outside uint64 reads as 0.
 * @param {string} circuit
 * @param {Readonly<Record<string, Uint8Array>>} segments
 * @returns {Uint8Array}
 */
export function stepActionDigestV2(circuit: string, segments: Readonly<Record<string, Uint8Array>>): Uint8Array;
/**
 * The witnesses and statement that open `segments` as a step of the v2 class `circuit` after the rolling hash
 * `prevRollHex`, under the mandate atoms, membership path and opened state of `context`, and the state the step
 * advances to. The segments may hold any bytes: the hash chain, K2, the window split, the state and the statement are
 * derived from them as the circuit derives them, and a value outside uint64 reads as 0.
 * @param {string} circuit
 * @param {Readonly<Record<string, Uint8Array>>} segments
 * @param {string} prevRollHex
 * @param {{ atoms: StepAtoms, path?: readonly PathLevel[], state: StepState, commitment?: Uint8Array, window?: StepWindow }} context
 * @returns {{ witnesses: Record<string, Uint8Array | StepAtoms | StepWindow | StepState | readonly PathLevel[]>, statement: Record<string, Uint8Array | bigint>, next: StepState }}
 */
export function stepOpeningV2(circuit: string, segments: Readonly<Record<string, Uint8Array>>, prevRollHex: string, context: {
    atoms: StepAtoms;
    path?: readonly PathLevel[];
    state: StepState;
    commitment?: Uint8Array;
    window?: StepWindow;
}): {
    witnesses: Record<string, Uint8Array | StepAtoms | StepWindow | StepState | readonly PathLevel[]>;
    statement: Record<string, Uint8Array | bigint>;
    next: StepState;
};
export function emitSteps2(): string;
/**
 * The statement and witnesses that open a v2 mandate in the mandate class `circuit`: C2 over the CBOR the segments render
 * to and the two v2 roots, and K2 over C and the atoms read from the same bytes, the asset as its v2 digest.
 * @param {string} circuit
 * @param {Readonly<Record<string, Uint8Array>>} segments
 * @param {{ counterpartyRootV2: Uint8Array, egressRootV2: Uint8Array }} roots
 * @returns {{ witnesses: Record<string, Uint8Array>, statement: { commitment: Uint8Array, atoms: Uint8Array } }}
 */
export function mandateOpeningV2(circuit: string, segments: Readonly<Record<string, Uint8Array>>, roots: {
    counterpartyRootV2: Uint8Array;
    egressRootV2: Uint8Array;
}): {
    witnesses: Record<string, Uint8Array>;
    statement: {
        commitment: Uint8Array;
        atoms: Uint8Array;
    };
};
/**
 * The hash chain that commits a v2 checkpoint's target roots in order: link n is 32 zero bytes and link i is SHA-256 of
 * `orynq:conduct:replay-targets:v2` zero-padded to 32 bytes, target i and link i + 1. The constructor seals link 0 (the
 * head); step i states link i + 1 (its `rest`), and the step whose rest is zero completes the checkpoint.
 * @param {readonly Uint8Array[]} targets
 * @returns {{ head: Uint8Array, rests: Uint8Array[] }}
 */
export function targetChainV2(targets: readonly Uint8Array[]): {
    head: Uint8Array;
    rests: Uint8Array[];
};
/**
 * The v2 replay contract: the sealed checkpoint state, the v2 mandate opening and every v2 step class in replay form.
 * @returns {string}
 */
export function emitReplayV2(): string;
/**
 * How many exact-length classes, and so circuits and verifier keys, the v1 encodings span. Arithmetic over the
 * template's bounds, not a measurement: the whole payment-action envelope, the same with ten-digit times and one asset,
 * the pairs of DID lengths of a mandate, and what a fixed-width encoding would leave per template (the trace sequence's
 * digits and the visibility's length).
 * @returns {{ paymentActionEnvelope: bigint, paymentActionFixedTimesAndAsset: bigint, mandateDidPairs: bigint, fixedWidthPerTemplate: bigint }}
 */
export function classCounts(): {
    paymentActionEnvelope: bigint;
    paymentActionFixedTimesAndAsset: bigint;
    mandateDidPairs: bigint;
    fixedWidthPerTemplate: bigint;
};
export const TEMPLATE: any;
export const TEMPLATE_V2: any;
export const CLASSES: any;
export function valueSpecs(kind: string): Map<string, Segment>;
export function classify(event: unknown): ClassifiedEvent;
export function classifyV2(event: unknown): ClassifiedEvent;
/**
 * The domain-prefixed preimage of a classified event.
 * @type {(classified: Pick<ClassifiedEvent, "kind" | "values">) => string}
 */
export const render: (classified: Pick<ClassifiedEvent, "kind" | "values">) => string;
/**
 * The domain-prefixed preimage of a classified v2 event.
 * @type {(classified: Pick<ClassifiedEvent, "kind" | "values">) => string}
 */
export const renderV2: (classified: Pick<ClassifiedEvent, "kind" | "values">) => string;
/**
 * The UTF-8 bytes of each value of a classified event: the witness segments of its opening.
 * @type {(classified: ClassifiedEvent) => Record<string, Uint8Array>}
 */
export const eventSegments: (classified: ClassifiedEvent) => Record<string, Uint8Array>;
/**
 * The uint a big-endian byte string encodes.
 * @type {(bytes: Uint8Array) => bigint}
 */
export const uintOfBigEndian: (bytes: Uint8Array) => bigint;
/**
 * The verdict code a guard event kind records: 0 for an action, the reason's code for a denial.
 * @type {(kind: string) => number}
 */
export const stepVerdict: (kind: string) => number;
export function allowlistPath(members: readonly string[], member: string, depth: number): {
    path: PathLevel[];
    root: Uint8Array;
};
export function allowlistLeafV2(leaf: Uint8Array): Uint8Array;
export function allowlistPathV2(members: readonly string[], member: string, depth: number): {
    path: PathLevel[];
    root: Uint8Array;
};
export function allowlistRootV2(members: readonly string[]): Uint8Array;
export function stepActionDigest(circuit: string, segments: Readonly<Record<string, Uint8Array>>): Uint8Array;
/** The depths the steps unit compiles a pure probe of the path gadget at. */
export const PATH_PROBE_DEPTHS: number[];
export const REPLAY_V1_CLASSES: readonly string[];
export function stateCommitmentV2(state: StepState): Uint8Array;
/**
 * The name of the v2 opening of the mandate class `circuit`.
 * @type {(circuit: string) => string}
 */
export const mandateCircuitV2Name: (circuit: string) => string;
/**
 * The step classes the v2 replay compiles: every steps2 class.
 * @type {readonly string[]}
 */
export const REPLAY_V2_STEPS: readonly string[];
/**
 * The mandate classes whose v2 opening the v2 replay compiles.
 * @type {readonly string[]}
 */
export const REPLAY_V2_MANDATES: readonly string[];
export type Segment = {
    c?: string;
    v?: string;
    lex?: string;
    max?: number;
    nonzero?: boolean;
};
export type ClassifiedEvent = {
    kind: string;
    values: Record<string, string>;
    lengths: Record<string, number>;
};
export type ClassifiedMandate = {
    lengths: Record<string, number>;
    segments: Record<string, Uint8Array>;
};
export type PathLevel = {
    active: boolean;
    sibRight: boolean;
    sib: Uint8Array;
};
export type StepAtoms = {
    notBefore: bigint;
    notAfter: bigint;
    assetDigest: Uint8Array;
    capAmount: bigint;
    windowSeconds: bigint;
    egressMode: bigint;
    counterpartyRoot: Uint8Array;
    egressRoot: Uint8Array;
};
export type StepWindow = {
    q: bigint;
    r: bigint;
    rClock: bigint;
};
export type StepState = {
    salt: Uint8Array;
    windowIndex: bigint;
    spent: bigint;
    lastTimestamp: bigint;
    lastGuardClock: bigint;
};
