import { describe, expect, it } from "vitest";
import { addEvent, addSpan, createTrace, type CustomEvent, type TraceRun } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  actionDigestHex, actionDigestV2Hex, buildAllowlistRoot, GUARD_EVENT_CUSTOM_KIND, GUARD_EVENT_V2_CUSTOM_KIND, MandateGuard, MemoryGuardLog,
  processTraceSink, toProcessTraceEvent, type GuardAction, type GuardEvent, type GuardEventSink, type MandateV1,
} from "../src/index.js";
import { snapshotGuardEvent } from "../src/events.js";

const REFUSAL = "a v2 guard event goes only to a process trace that holds its mandate's v2 guard events alone";
const MANDATE = "5a".repeat(32);
const CONTEXT = { id: "550e8400-e29b-41d4-a716-000000000000", seq: 0, timestamp: "2026-10-27T00:00:00.000Z", visibility: "private" as const };
const payment: GuardAction = { kind: "payment", asset: "lovelace", amount: 1n, counterparty: "supplier", timestamp: 7n };
const fields = (seq: bigint, actionDigest: string, mandateCommitment = MANDATE) =>
  ({ seq, timestamp: 7n, enforcedAt: 7n, mandateCommitment, actionDigest, actionKind: "payment" as const, action: payment });
const v2 = (seq: bigint, mandateCommitment = MANDATE) =>
  ({ type: "orynq.conduct.guard.action.v2", ...fields(seq, actionDigestV2Hex(payment), mandateCommitment) }) as GuardEvent;

async function trace() {
  const run = await createTrace({ agentId: "guard-v2-trace" });
  const span = addSpan(run, { name: "guard" }).id;
  return { run, span, sink: processTraceSink(run, span, "private") };
}
const foreign = (run: TraceRun, span: string, eventType = "other", data: Record<string, unknown> = {}) => addEvent(run, span, { kind: "custom", eventType, data });

describe("a guard event's type is read once", () => {
  // `type` answers its reads in order, then keeps the last answer.
  function answering(types: readonly string[], actionDigest: string): { event: GuardEvent; reads: () => number } {
    let reads = 0;
    const event = { ...fields(0n, actionDigest) } as Record<string, unknown>;
    Object.defineProperty(event, "type", { enumerable: true, configurable: true, get: () => types[Math.min(reads++, types.length - 1)] });
    return { event: event as unknown as GuardEvent, reads: () => reads };
  }
  function proxied(types: readonly string[], actionDigest: string): { event: GuardEvent; reads: () => number } {
    let reads = 0;
    const target = { type: types[0], ...fields(0n, actionDigest) };
    const event = new Proxy(target, { get: (object, key, receiver) => (key === "type" ? types[Math.min(reads++, types.length - 1)] : Reflect.get(object, key, receiver)) });
    return { event: event as unknown as GuardEvent, reads: () => reads };
  }
  const flips = [
    { types: ["orynq.conduct.guard.action.v2", "orynq.conduct.guard.action.v1"], digest: actionDigestHex(payment), name: "v2 then v1, v1 digest" },
    { types: ["orynq.conduct.guard.action.v2", "orynq.conduct.guard.action.v1"], digest: actionDigestV2Hex(payment), name: "v2 then v1, v2 digest" },
    { types: ["orynq.conduct.guard.action.v1", "orynq.conduct.guard.action.v2"], digest: actionDigestV2Hex(payment), name: "v1 then v2, v2 digest" },
    { types: ["orynq.conduct.guard.action.v1", "orynq.conduct.guard.action.v2"], digest: actionDigestHex(payment), name: "v1 then v2, v1 digest" },
  ];
  const outcome = (run: () => CustomEvent) => {
    try {
      const traced = run();
      return { eventType: traced.eventType, dataType: traced.data.type as string };
    } catch (error) {
      return { refused: (error as Error).message };
    }
  };
  const consistent = (result: ReturnType<typeof outcome>, first: string, digestVersion: string) => {
    if (first.endsWith(digestVersion)) expect(result).toEqual({ eventType: first.endsWith("v2") ? GUARD_EVENT_V2_CUSTOM_KIND : GUARD_EVENT_CUSTOM_KIND, dataType: first });
    else expect(result).toEqual({ refused: "invalid guard event fields or action digest" });
  };

  it.each(flips)("toProcessTraceEvent, through a getter ($name): one read, one encoding", ({ types, digest }) => {
    const { event, reads } = answering(types, digest);
    consistent(outcome(() => toProcessTraceEvent(event, CONTEXT)), types[0]!, digest === actionDigestV2Hex(payment) ? "v2" : "v1");
    expect(reads()).toBe(1);
  });

  it.each(flips)("toProcessTraceEvent, through a Proxy ($name): one read, one encoding", ({ types, digest }) => {
    const { event, reads } = proxied(types, digest);
    consistent(outcome(() => toProcessTraceEvent(event, CONTEXT)), types[0]!, digest === actionDigestV2Hex(payment) ? "v2" : "v1");
    expect(reads()).toBe(1);
  });

  it.each([["getter", answering], ["Proxy", proxied]] as const)("processTraceSink through a %s: v1 bytes never go out under the v2 label, and a foreign event before it is refused", async (_name, make) => {
    const { run, span, sink } = await trace();
    await foreign(run, span);
    const { event, reads } = make(["orynq.conduct.guard.action.v2", "orynq.conduct.guard.action.v1"], actionDigestHex(payment));
    expect(() => sink(event)).toThrow("invalid guard event fields or action digest");
    expect(reads()).toBe(1);
    const { event: v2Typed, reads: v2Reads } = make(["orynq.conduct.guard.action.v2", "orynq.conduct.guard.action.v1"], actionDigestV2Hex(payment));
    await expect((async () => sink(v2Typed))()).rejects.toThrow(REFUSAL);
    expect(v2Reads()).toBe(1);
    expect(run.events).toHaveLength(1);
  });
});

describe("one dedicated trace per mandate's v2 guard run, checked before the append", () => {
  it("accepts a run of consecutive guard sequences, starting at any sequence in an empty trace", async () => {
    const { run, sink } = await trace();
    for (const seq of [4n, 5n, 6n]) await expect(sink(v2(seq)), String(seq)).resolves.toMatchObject({ kind: "custom", eventType: GUARD_EVENT_V2_CUSTOM_KIND });
    expect((run.events as CustomEvent[]).map(event => event.data.seq)).toEqual(["00000000000000000004", "00000000000000000005", "00000000000000000006"]);
  });

  it("reads every field of a v2 event once, accepted after a recorded predecessor, and records it under that one copy", async () => {
    const { run, sink } = await trace();
    await expect(sink(v2(0n))).resolves.toMatchObject({ kind: "custom" });
    // Every way a field can be read is counted: a get, a property descriptor (Object.hasOwn, a spread) and an `in` test.
    const reads = new Map<string, number>();
    const count = (trap: string, prefix: string, key: string | symbol) => reads.set(`${trap} ${prefix}${String(key)}`, (reads.get(`${trap} ${prefix}${String(key)}`) ?? 0) + 1);
    const counted = <T extends object>(target: T, prefix: string): T => new Proxy(target, {
      get: (object, key, receiver) => (count("get", prefix, key), Reflect.get(object, key, receiver)),
      getOwnPropertyDescriptor: (object, key) => (count("descriptor", prefix, key), Reflect.getOwnPropertyDescriptor(object, key)),
      has: (object, key) => (count("has", prefix, key), Reflect.has(object, key)),
    });
    const { action, ...rest } = v2(1n);
    const event = counted({ ...rest, action: counted({ ...action }, "action.") }, "");
    const traced = await sink(event as GuardEvent) as CustomEvent;
    expect(traced.data.seq).toBe("00000000000000000001");
    const keys = [...Object.keys(rest), "action", ...Object.keys(action).map(key => `action.${key}`)];
    // One spread copies each field: one descriptor and one get per field, and nothing else of the caller's objects is read.
    expect([...reads.keys()].sort()).toEqual(keys.flatMap(key => [`descriptor ${key}`, `get ${key}`]).sort());
    expect([...reads].filter(([, n]) => n !== 1)).toEqual([]);
    await expect(sink(v2(2n))).resolves.toMatchObject({ kind: "custom" });
    expect(run.events).toHaveLength(3);
  });

  it("refuses a guard event after a custom event that only claims the v2 label and the mandate, and leaves the trace as it was", async () => {
    const { run, span, sink } = await trace();
    await foreign(run, span);
    await foreign(run, span, GUARD_EVENT_V2_CUSTOM_KIND, { mandateCommitment: MANDATE, seq: "00000000000000000000", type: "orynq.conduct.guard.action.v2" });
    await expect(sink(v2(0n))).rejects.toThrow(REFUSAL);
    await expect(sink(v2(1n))).rejects.toThrow(REFUSAL);
    expect(run.events).toHaveLength(2);
  });

  it("refuses a guard sequence that restarts or skips, and leaves the trace as it was", async () => {
    const { run, sink } = await trace();
    await sink(v2(0n));
    await sink(v2(1n));
    for (const seq of [0n, 1n, 3n]) await expect(sink(v2(seq)), String(seq)).rejects.toThrow(REFUSAL);
    expect(run.events).toHaveLength(2);
    const traced = await sink(v2(2n));
    expect(run.events).toHaveLength(3);
    expect(run.events[2]).toBe(traced);
  });

  it("refuses a guard event after a non-custom event, and leaves the trace unchanged", async () => {
    const { run, span, sink } = await trace();
    await addEvent(run, span, { kind: "observation", observation: "a tool ran" });
    await expect(sink(v2(0n))).rejects.toThrow(REFUSAL);
    expect(run.events.map(event => event.kind)).toEqual(["observation"]);
  });

  it("refuses a guard event after a foreign one, leaves the trace unchanged, and refuses every retry", async () => {
    const { run, span, sink } = await trace();
    await foreign(run, span);
    for (const seq of [0n, 0n, 1n]) await expect(sink(v2(seq))).rejects.toThrow(REFUSAL);
    expect(run.events).toHaveLength(1);
  });

  it("refuses another mandate's guard events, and the same mandate's v1 events, as predecessors", async () => {
    const other = await trace();
    await other.sink(v2(0n, "6b".repeat(32)));
    await expect(other.sink(v2(1n))).rejects.toThrow(REFUSAL);
    const mixed = await trace();
    await mixed.sink({ type: "orynq.conduct.guard.action.v1", ...fields(0n, actionDigestHex(payment)) } as GuardEvent);
    await expect(mixed.sink(v2(1n))).rejects.toThrow(REFUSAL);
    expect([other.run.events.length, mixed.run.events.length]).toEqual([1, 1]);
  });

  it("refuses the first guard event of an empty trace when another append was queued first, and every later one", async () => {
    const { run, span, sink } = await trace();
    const racing = foreign(run, span);
    await expect(sink(v2(0n))).rejects.toThrow(REFUSAL);
    await racing;
    await expect(sink(v2(1n))).rejects.toThrow(REFUSAL);
    await expect(sink(v2(0n))).rejects.toThrow(REFUSAL);
  });

  it("refuses for good a trace where a concurrent append landed before the guard event", async () => {
    const { run, span, sink } = await trace();
    await sink(v2(0n));
    const racing = foreign(run, span);
    await expect(sink(v2(1n))).rejects.toThrow(REFUSAL);
    await racing;
    await expect(sink(v2(2n))).rejects.toThrow(REFUSAL);
    await expect(sink(v2(1n))).rejects.toThrow(REFUSAL);
  });
});

const mandate = (): MandateV1 => ({
  schemaVersion: 1n, mandateId: new Uint8Array(16).fill(0x42), principalDid: "did:key:z123456789", agentDid: "did:key:z987654321",
  didFormatVersion: 0n, spendCap: { asset: "lovelace", amount: 10n, windowSeconds: 3600n },
  counterpartyAllowlistRoot: buildAllowlistRoot(["supplier"]), egressPolicy: { mode: 1n, allowlistRoot: buildAllowlistRoot(["api.example.com"]) },
  approvedMeasurementSetRoot: new Uint8Array(32), validityWindow: { notBefore: 0n, notAfter: 100_000n },
  disclosurePolicy: { committeeId: "c", threshold: 1n, committeeSize: 1n },
});
const pay = (amount: bigint, timestamp = 7200n): GuardAction => ({ kind: "payment", asset: "lovelace", amount, counterparty: "supplier", timestamp });

function guardOn(run: TraceRun, span: string, history: unknown = "fresh", log = new MemoryGuardLog()) {
  const record = processTraceSink(run, span, "private");
  const onEvent: GuardEventSink = async (event, previous) => {
    const head = log.append(event, previous);
    await record(event);
    return head;
  };
  return { log, guard: new MandateGuard({ mandate: mandate(), counterpartyAllowlist: ["supplier"], egressAllowlist: ["api.example.com"], now: () => 7300n, onEvent, history: history as "fresh", eventVersion: 2 }) };
}

describe("MandateGuard eventVersion 2 and the dedicated trace", () => {
  it("refuses a second fresh guard of the same mandate in a trace the first one writes", async () => {
    const { run, span } = await trace();
    const first = guardOn(run, span);
    await first.guard.enforceAsync(pay(6n));
    await first.guard.enforceAsync(pay(1n, 7201n));
    await expect(guardOn(run, span).guard.enforceAsync(pay(1n, 7202n))).rejects.toThrow(REFUSAL);
    expect(run.events).toHaveLength(2);
  });

  it("refuses a guard restored from its log after a refusal, so the trace never takes the next event", async () => {
    const { run, span } = await trace();
    const first = guardOn(run, span);
    await foreign(run, span);
    await expect(first.guard.enforceAsync(pay(1n))).rejects.toThrow(REFUSAL);
    const restored = guardOn(run, span, first.log.history(), first.log);
    await expect(restored.guard.enforceAsync(pay(1n, 7201n))).rejects.toThrow(REFUSAL);
    expect(run.events).toHaveLength(1);
  });
});

describe("v2 denial shape", () => {
  const denial = (extra: Record<string, unknown>) =>
    ({ type: "orynq.conduct.guard.denial.v2", ...fields(0n, actionDigestV2Hex(payment)), reason: "SPEND_CAP_EXCEEDED", rule: "payment exceeds the remaining window spend cap", ...extra }) as unknown as GuardEvent;

  it("accepts a v2 denial with its reason's rule", () => {
    expect(snapshotGuardEvent(denial({})).type).toBe("orynq.conduct.guard.denial.v2");
  });

  it("refuses a v2 denial with another rule, an unknown reason or a reason that is not a string", () => {
    for (const extra of [{ rule: "another rule" }, { reason: "NOT_A_REASON" }, { reason: ["SPEND_CAP_EXCEEDED"] }]) {
      expect(() => snapshotGuardEvent(denial(extra)), JSON.stringify(extra)).toThrow("invalid guard denial reason or rule");
    }
  });

  it("refuses a v2 action that carries a denial's reason or rule", () => {
    for (const extra of [{ reason: "SPEND_CAP_EXCEEDED" }, { rule: "payment exceeds the remaining window spend cap" }]) {
      expect(() => snapshotGuardEvent({ ...v2(0n), ...extra } as GuardEvent), Object.keys(extra)[0]).toThrow("unknown guard event field");
    }
  });
});
