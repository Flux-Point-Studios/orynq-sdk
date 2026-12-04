import { actionDigestHex, actionDigestV2Hex, assetDigestHex, validateAction, type GuardAction } from "./actions.js";
import { allowlistLeaf } from "./allowlist.js";
import { bytesToHex } from "./bytes.js";
import { snapshotRecord } from "./snapshot.js";
import { DENIAL_RULES, type DenialReason } from "./verdict.js";
import { addEvent, type CustomEvent, type TraceEvent, type TraceRun, type Visibility } from "@fluxpointstudios/orynq-sdk-process-trace";

export const GUARD_EVENT_CUSTOM_KIND = "orynq.conduct.guard.v1";
export const GUARD_EVENT_V2_CUSTOM_KIND = "orynq.conduct.guard.v2";

/** The guard event encoding: 1 writes raw identifiers and shortest decimals, 2 fixed-width decimals and identifier digests. */
export type GuardEventVersion = 1 | 2;

interface GuardEventBase {
  readonly seq: bigint;
  readonly timestamp: bigint;
  readonly enforcedAt: bigint;
  readonly mandateCommitment: string;
  readonly actionDigest: string;
  readonly actionKind: GuardAction["kind"];
}

export interface GuardActionEvent extends GuardEventBase {
  readonly type: "orynq.conduct.guard.action.v1" | "orynq.conduct.guard.action.v2";
  readonly action: GuardAction;
}

export interface GuardDenialEvent extends GuardEventBase {
  readonly type: "orynq.conduct.guard.denial.v1" | "orynq.conduct.guard.denial.v2";
  readonly action: GuardAction;
  readonly reason: DenialReason;
  readonly rule: string;
}

export type GuardEvent = GuardActionEvent | GuardDenialEvent;

const GUARD_EVENT_KEYS = ["type", "seq", "timestamp", "enforcedAt", "mandateCommitment", "actionDigest", "actionKind", "action"];
const DENIAL_KEYS = ["reason", "rule"];

const EVENT_TYPES: Readonly<Record<string, { readonly version: GuardEventVersion; readonly denial: boolean }>> = {
  "orynq.conduct.guard.action.v1": { version: 1, denial: false },
  "orynq.conduct.guard.denial.v1": { version: 1, denial: true },
  "orynq.conduct.guard.action.v2": { version: 2, denial: false },
  "orynq.conduct.guard.denial.v2": { version: 2, denial: true },
};

/** The guard event types of an encoding. */
export const guardEventTypes = (version: GuardEventVersion) =>
  ({ action: `orynq.conduct.guard.action.v${version}`, denial: `orynq.conduct.guard.denial.v${version}` }) as const;

const actionDigestOf = (version: GuardEventVersion, action: GuardAction): string => (version === 2 ? actionDigestV2Hex(action) : actionDigestHex(action));

export function snapshotGuardEvent(source: GuardEvent): GuardEvent {
  const fields = snapshotRecord(source, [], "unknown guard event field", [...GUARD_EVENT_KEYS, ...DENIAL_KEYS]);
  const event = { ...fields, action: { ...(fields.action as GuardAction) } } as GuardEvent;
  validateAction(event.action);
  const kind = typeof event.type === "string" && Object.hasOwn(EVENT_TYPES, event.type) ? EVENT_TYPES[event.type] : undefined;
  if (kind === undefined) throw new Error("invalid guard event type");
  if ([event.seq, event.timestamp, event.enforcedAt].some(value => typeof value !== "bigint" || value < 0n || value >= 1n << 64n)
    || event.timestamp !== event.action.timestamp || event.actionKind !== event.action.kind
    || typeof event.mandateCommitment !== "string" || !/^[0-9a-f]{64}$/.test(event.mandateCommitment)
    || event.actionDigest !== actionDigestOf(kind.version, event.action)) {
    throw new Error("invalid guard event fields or action digest");
  }
  const { reason, rule } = event as GuardDenialEvent;
  if (kind.denial && (typeof reason !== "string" || !Object.hasOwn(DENIAL_RULES, reason) || rule !== DENIAL_RULES[reason])) {
    throw new Error("invalid guard denial reason or rule");
  }
  if (!kind.denial && DENIAL_KEYS.some(key => Object.hasOwn(event, key))) throw new Error("unknown guard event field");
  Object.freeze(event.action);
  return Object.freeze(event);
}

/** The guard event's encoding, by its type. */
export const guardEventVersion = (event: GuardEvent): GuardEventVersion => (event.type.endsWith(".v2") ? 2 : 1);

const DECIMAL_WIDTH = 20;
const dec20 = (value: bigint) => value.toString().padStart(DECIMAL_WIDTH, "0");
const leafHex = (member: string) => bytesToHex(allowlistLeaf(member));

// Every decimal at 20 digits; the asset as its asset digest and the counterparty or destination as its allowlist leaf.
function guardEventDataV2(event: GuardEvent): CustomEvent["data"] {
  const action = event.action.kind === "payment"
    ? { ...event.action, amount: dec20(event.action.amount), asset: assetDigestHex(event.action.asset), counterparty: leafHex(event.action.counterparty), timestamp: dec20(event.action.timestamp) }
    : { ...event.action, destination: leafHex(event.action.destination), timestamp: dec20(event.action.timestamp) };
  return { ...event, seq: dec20(event.seq), timestamp: dec20(event.timestamp), enforcedAt: dec20(event.enforcedAt), action };
}

// The data of a snapshotted event.
function dataOf(event: GuardEvent): CustomEvent["data"] {
  if (guardEventVersion(event) === 2) return guardEventDataV2(event);
  const action = event.action.kind === "payment"
    ? { ...event.action, amount: event.action.amount.toString(), timestamp: event.action.timestamp.toString() }
    : { ...event.action, timestamp: event.action.timestamp.toString() };
  return { ...event, seq: event.seq.toString(), timestamp: event.timestamp.toString(), enforcedAt: event.enforcedAt.toString(), action };
}

export function guardEventData(source: GuardEvent): CustomEvent["data"] {
  return dataOf(snapshotGuardEvent(source));
}

// The trace fields of a snapshotted event: its custom type and its data both follow from the one copy.
function fieldsOf(event: GuardEvent, visibility: Visibility) {
  const eventType = guardEventVersion(event) === 2 ? GUARD_EVENT_V2_CUSTOM_KIND : GUARD_EVENT_CUSTOM_KIND;
  return { kind: "custom" as const, eventType, visibility, data: dataOf(event) };
}

const DEDICATED_TRACE = "a v2 guard event goes only to a process trace that holds its mandate's v2 guard events alone";

// The v2 guard events processTraceSink recorded, by the trace event each became, with their mandate and guard sequence.
const recordedV2Events = new WeakMap<TraceEvent, { readonly mandateCommitment: string; readonly seq: bigint }>();

// A v2 guard run is one trace of its mandate's guard events alone, so each event opens from the rolling root the previous
// one left. The run must hold no event yet, or end with this mandate's v2 guard event that this module recorded, one
// guard sequence before `event`. Returns that predecessor.
function dedicatedPredecessor(run: TraceRun, event: GuardEvent): TraceEvent | undefined {
  const last = run.events.at(-1);
  if (last === undefined) return undefined;
  const recorded = recordedV2Events.get(last);
  if (recorded === undefined || recorded.mandateCommitment !== event.mandateCommitment || recorded.seq + 1n !== event.seq) throw new Error(DEDICATED_TRACE);
  return last;
}

// Trace metadata belongs to the containing run; guard times and sequence stay exact in data.
export function toProcessTraceEvent(
  event: GuardEvent,
  context: Pick<CustomEvent, "id" | "seq" | "timestamp" | "visibility">,
): CustomEvent {
  return { id: context.id, seq: context.seq, timestamp: context.timestamp, ...fieldsOf(snapshotGuardEvent(event), context.visibility) };
}

// The returned promise settles when the trace holds the event. It reports no log head, so a guard refuses it as its
// only sink: compose it after a durable log append that returns the head, and use enforceAsync. It snapshots the event
// once. A v2 event is refused before it is appended unless the trace is empty or ends with the same mandate's v2 guard
// event at the previous guard sequence; if another append lands first, the event is refused and the trace takes no
// further v2 event.
export function processTraceSink(run: TraceRun, spanId: string, visibility: Visibility = "private"): (event: GuardEvent) => Promise<TraceEvent> {
  return source => {
    const event = snapshotGuardEvent(source);
    if (guardEventVersion(event) !== 2) return addEvent(run, spanId, fieldsOf(event, visibility));
    let previous: TraceEvent | undefined;
    try {
      previous = dedicatedPredecessor(run, event);
    } catch (refusal) {
      return Promise.reject(refusal);
    }
    return addEvent(run, spanId, fieldsOf(event, visibility)).then(traced => {
      const at = run.events.indexOf(traced);
      if (at < 0 || run.events[at - 1] !== previous) throw new Error(DEDICATED_TRACE);
      recordedV2Events.set(traced, { mandateCommitment: event.mandateCommitment, seq: event.seq });
      return traced;
    });
  };
}
