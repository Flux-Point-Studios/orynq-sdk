import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalize } from "@fluxpointstudios/orynq-sdk-core/utils";
import { addEvent, addSpan, computeEventHash, createTrace, getGenesisHash, updateRollingHash, type CustomEvent, type TraceRun } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  ACTION_DIGEST_V2_DOMAIN, actionDigestHex, actionDigestV2Hex, allowlistLeaf, ASSET_DIGEST_DOMAIN, assetDigestHex, buildAllowlistRoot, cborEncode,
  GUARD_EVENT_CUSTOM_KIND, GUARD_EVENT_V2_CUSTOM_KIND, GuardConfigError, MandateGuard, MemoryGuardLog, nextGuardLogHead, processTraceSink,
  toProcessTraceEvent, type GuardAction, type GuardEvent, type GuardEventSink, type MandateV1,
} from "../src/index.js";
import { snapshotGuardEvent } from "../src/events.js";

interface Vector {
  name: string;
  action: Record<string, string>;
  seq: string;
  enforcedAt: string;
  reason?: string;
  rule?: string;
  actionDigest: string;
  canonical: string;
  preimageBytes: number;
  eventHash: string;
  rollAfter: string;
}
const vectors: { context: { id: string; seq: number; timestamp: string; visibility: "private" }; mandateCommitment: string; genesis: string; cases: Vector[] } =
  JSON.parse(readFileSync(new URL("./fixtures/guard-v2-vectors.json", import.meta.url), "utf8"));

const actionOf = ({ action: a }: Vector): GuardAction => (a.kind === "payment"
  ? { kind: "payment", asset: a.asset!, amount: BigInt(a.amount!), counterparty: a.counterparty!, timestamp: BigInt(a.timestamp!) }
  : { kind: "egress", destination: a.destination!, timestamp: BigInt(a.timestamp!) });

function eventOf(v: Vector, actionDigest = actionDigestV2Hex(actionOf(v)), version = 2): GuardEvent {
  const action = actionOf(v);
  const base = { seq: BigInt(v.seq), timestamp: action.timestamp, enforcedAt: BigInt(v.enforcedAt), mandateCommitment: vectors.mandateCommitment, actionDigest, actionKind: action.kind, action };
  return (v.reason === undefined
    ? { type: `orynq.conduct.guard.action.v${version}`, ...base }
    : { type: `orynq.conduct.guard.denial.v${version}`, ...base, reason: v.reason, rule: v.rule }) as GuardEvent;
}

const dataOf = (event: GuardEvent) => toProcessTraceEvent(event, vectors.context).data as Record<string, unknown> & { action: Record<string, string> };
const sha256Hex = (...parts: (string | Uint8Array)[]) => parts.reduce((hash, part) => hash.update(part), createHash("sha256")).digest("hex");

describe("orynq.conduct.guard.v2 known answers, computed by Python hashlib", () => {
  it("pins the v2 domains, the custom event type and the rolling genesis", async () => {
    expect(ASSET_DIGEST_DOMAIN).toBe("orynq:conduct:asset:v1|");
    expect(ACTION_DIGEST_V2_DOMAIN).toBe("orynq:conduct:guard:action:v2");
    expect(GUARD_EVENT_V2_CUSTOM_KIND).toBe("orynq.conduct.guard.v2");
    expect(GUARD_EVENT_CUSTOM_KIND).toBe("orynq.conduct.guard.v1");
    expect(await getGenesisHash()).toBe(vectors.genesis);
  });

  it.each(vectors.cases)("$name: action digest, canonical process-trace event, event hash and one rolling step", async v => {
    const event = eventOf(v);
    expect(actionDigestV2Hex(event.action)).toBe(v.actionDigest);
    const trace = toProcessTraceEvent(event, vectors.context);
    expect(canonicalize(trace)).toBe(v.canonical);
    expect(Buffer.byteLength(`poi-trace:event:v1|${canonicalize(trace)}`)).toBe(v.preimageBytes);
    expect(await computeEventHash(trace)).toBe(v.eventHash);
    expect(await updateRollingHash({ currentHash: vectors.genesis, itemCount: 0 }, v.eventHash)).toEqual({ currentHash: v.rollAfter, itemCount: 1 });
  });

  it("writes every guard decimal at exactly 20 digits, from 0 to 2^64 - 1", () => {
    for (const v of vectors.cases) {
      const data = dataOf(eventOf(v));
      const decimals = [data.seq, data.timestamp, data.enforcedAt, data.action.timestamp, ...(data.action.amount === undefined ? [] : [data.action.amount])];
      for (const value of decimals) expect(value, v.name).toMatch(/^[0-9]{20}$/);
      expect(BigInt(data.seq as string), v.name).toBe(BigInt(v.seq));
    }
    const max = vectors.cases.find(v => v.name === "uint64 maxima and long identifiers")!;
    expect(dataOf(eventOf(max)).action.amount).toBe("18446744073709551615");
    expect(dataOf(eventOf(vectors.cases.find(v => v.name === "smallest values")!)).action.timestamp).toBe("00000000000000000000");
  });

  it("writes each identifier as its domain-separated digest, never the raw value or an undomained digest", () => {
    for (const v of vectors.cases) {
      const { action } = dataOf(eventOf(v));
      const pairs: [string, string, string][] = v.action.kind === "payment"
        ? [[action.asset!, v.action.asset!, ASSET_DIGEST_DOMAIN], [action.counterparty!, v.action.counterparty!, "orynq:conduct:allowlist:leaf:v1|"]]
        : [[action.destination!, v.action.destination!, "orynq:conduct:allowlist:leaf:v1|"]];
      for (const [written, raw, domain] of pairs) {
        expect(written, v.name).toBe(sha256Hex(domain, cborEncode(raw)));
        expect(written, v.name).not.toBe(sha256Hex(cborEncode(raw)));
        expect(written, v.name).not.toBe(sha256Hex(raw));
        expect(written, v.name).not.toBe(raw);
      }
    }
    expect(assetDigestHex("lovelace")).toBe(sha256Hex(ASSET_DIGEST_DOMAIN, cborEncode("lovelace")));
    expect(Buffer.from(allowlistLeaf("supplier")).toString("hex")).toBe(dataOf(eventOf(vectors.cases[0]!)).action.counterparty);
  });

  it("is what docs/guard-event-v2.cddl states: its domains, its widths and the payment action preimage length", () => {
    const cddl = readFileSync(new URL("../docs/guard-event-v2.cddl", import.meta.url), "utf8");
    for (const text of [ASSET_DIGEST_DOMAIN, ACTION_DIGEST_V2_DOMAIN, "orynq:conduct:allowlist:leaf:v1|", "poi-trace:event:v1|", 'dec20 = text .regexp "[0-9]{20}"']) expect(cddl).toContain(text);
    expect(cddl).toContain(`a payment action event is ${vectors.cases[0]!.preimageBytes} bytes`);
  });

  it("binds each type string to its own encoding: a v2 type with a v1 action digest, or a v1 type with a v2 one, is refused", () => {
    const v = vectors.cases[0]!;
    expect(() => snapshotGuardEvent(eventOf(v, actionDigestHex(actionOf(v)), 2))).toThrow("invalid guard event fields or action digest");
    expect(() => snapshotGuardEvent(eventOf(v, actionDigestV2Hex(actionOf(v)), 1))).toThrow("invalid guard event fields or action digest");
    const v1 = dataOf(eventOf(v, actionDigestHex(actionOf(v)), 1));
    expect(v1.type).toBe("orynq.conduct.guard.action.v1");
    expect(v1.seq).toBe("0");
    expect(v1.action).toEqual({ ...v.action });
    expect(toProcessTraceEvent(eventOf(v, actionDigestHex(actionOf(v)), 1), vectors.context).eventType).toBe(GUARD_EVENT_CUSTOM_KIND);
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
const ACTIONS: GuardAction[] = [pay(6n), { kind: "egress", destination: "api.example.com", timestamp: 7201n }, pay(5n, 7202n), pay(4n, 7203n)];
const config = (onEvent: GuardEventSink, extra: object = {}) =>
  ({ mandate: mandate(), counterpartyAllowlist: ["supplier"], egressAllowlist: ["api.example.com"], now: () => 7300n, onEvent, ...extra });

// A guard of `version` whose sink appends to `log` and then to a process trace run of its own.
async function tracedGuard(eventVersion?: 1 | 2) {
  const log = new MemoryGuardLog();
  const run = await createTrace({ agentId: "guard-v2" });
  const span = addSpan(run, { name: "guard" }).id;
  const trace = processTraceSink(run, span, "private");
  const guard = new MandateGuard(config(async (event, previous) => {
    const head = log.append(event, previous);
    await trace(event);
    return head;
  }, { history: "fresh", ...(eventVersion === undefined ? {} : { eventVersion }) }));
  return { guard, log, run, span };
}

describe("MandateGuard with eventVersion 2", () => {
  it("records v2 events whose hashes are computeEventHash's and whose rolling root is updateRollingHash's over them", async () => {
    const { guard, run } = await tracedGuard(2);
    const decisions = [];
    for (const action of ACTIONS) decisions.push(await guard.enforceAsync(action));
    expect(decisions.map(d => d.allowed)).toEqual([true, true, false, true]);
    let state = { currentHash: await getGenesisHash(), itemCount: 0 };
    for (const event of run.events as CustomEvent[]) {
      expect(event.eventType).toBe(GUARD_EVENT_V2_CUSTOM_KIND);
      expect(event.data.type).toMatch(/^orynq\.conduct\.guard\.(action|denial)\.v2$/);
      expect(await computeEventHash(event)).toBe(event.hash);
      state = await updateRollingHash(state, event.hash!);
    }
    expect(state).toEqual({ currentHash: run.rollingHash, itemCount: ACTIONS.length });
  });

  it("still records v1 events when no version is named", async () => {
    const { guard, run } = await tracedGuard();
    await guard.enforceAsync(ACTIONS[0]!);
    expect((run.events[0] as CustomEvent).eventType).toBe(GUARD_EVENT_CUSTOM_KIND);
    expect((run.events[0] as CustomEvent).data.type).toBe("orynq.conduct.guard.action.v1");
  });

  it("restores from a v2 history to the same head, then decides and records the next action exactly as the original", async () => {
    const original = await tracedGuard(2);
    for (const action of ACTIONS.slice(0, 3)) await original.guard.enforceAsync(action);
    const history = original.log.history();
    const appended: GuardEvent[] = [];
    const restored = new MandateGuard(config((event, previous) => { appended.push(event); return nextGuardLogHead(previous, event); }, { history, eventVersion: 2 }));
    expect(restored.head).toEqual(original.guard.head);
    expect(restored.spentInWindow(7203n)).toBe(original.guard.spentInWindow(7203n));
    const next = ACTIONS[3]!;
    expect(restored.enforce(next)).toEqual(await original.guard.enforceAsync(next));
    expect(restored.head).toEqual(original.guard.head);
    const recorded = original.log.history().events.at(-1)!;
    expect(history.events.map(event => event.type)).toEqual(["orynq.conduct.guard.action.v2", "orynq.conduct.guard.action.v2", "orynq.conduct.guard.denial.v2"]);
    expect(canonicalize(dataOf(appended[0]!))).toBe(canonicalize(dataOf(recorded)));
  });

  it("refuses an encoding other than 1 or 2", () => {
    for (const eventVersion of [0, 3, "2", null]) {
      expect(() => new MandateGuard(config((event, previous) => nextGuardLogHead(previous, event), { history: "fresh", eventVersion }))).toThrow("eventVersion must be 1 or 2");
    }
  });

  it("refuses to restore a v2 history as v1, or a v1 history as v2", async () => {
    for (const [written, read] of [[2, 1], [1, 2]] as const) {
      const { guard, log } = await tracedGuard(written);
      await guard.enforceAsync(ACTIONS[0]!);
      const restore = () => new MandateGuard(config((event, previous) => nextGuardLogHead(previous, event), { history: log.history(), eventVersion: read }));
      expect(restore).toThrow(GuardConfigError);
      expect(restore).toThrow("invalid recorded guard event: event does not match replayed decision");
    }
  });
});

describe("one dedicated process trace per mandate's v2 guard run", () => {
  const foreign = (run: TraceRun, span: string) => addEvent(run, span, { kind: "custom", eventType: "other", data: {} });
  const refusal = "a v2 guard event goes only to a process trace that holds its mandate's v2 guard events alone";

  it("refuses a v2 guard event whose run holds another event before it", async () => {
    const first = await tracedGuard(2);
    await foreign(first.run, first.span);
    await expect(first.guard.enforceAsync(ACTIONS[0]!)).rejects.toThrow(refusal);

    const later = await tracedGuard(2);
    await later.guard.enforceAsync(ACTIONS[0]!);
    await foreign(later.run, later.span);
    await expect(later.guard.enforceAsync(ACTIONS[1]!)).rejects.toThrow(refusal);
  });

  it("refuses another mandate's v2 guard events in the same run", async () => {
    const run = await createTrace({ agentId: "shared" });
    const span = addSpan(run, { name: "guard" }).id;
    const sink = processTraceSink(run, span, "private");
    const v = vectors.cases[0]!;
    await sink(eventOf(v));
    const other = { ...eventOf(v), seq: 1n, mandateCommitment: "6b".repeat(32) } as GuardEvent;
    await expect(sink(other)).rejects.toThrow(refusal);
  });

  it("refuses a v2 guard event after the same mandate's v1 guard event", async () => {
    const run = await createTrace({ agentId: "mixed" });
    const sink = processTraceSink(run, addSpan(run, { name: "guard" }).id, "private");
    const v = vectors.cases[0]!;
    await sink(eventOf(v, actionDigestHex(actionOf(v)), 1));
    await expect(sink({ ...eventOf(v), seq: 1n } as GuardEvent)).rejects.toThrow(refusal);
  });

  it("accepts v1 guard events among other events, as before", async () => {
    const { guard, run, span } = await tracedGuard(1);
    await foreign(run, span);
    await expect(guard.enforceAsync(ACTIONS[0]!)).resolves.toEqual({ allowed: true });
  });
});
