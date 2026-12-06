// The PoAC rehearsal's synthetic mandate, its guarded payments and the replay checkpoints that pin them: a real
// MandateGuard enforces each payment, its sink records the guard event in one process trace, and each trace event is
// opened as a replay step. The values fit the replay's step profiles, which open one-digit timestamps and amounts.
import {
  buildAllowlistRoot, conductCheckpointRoot, MandateGuard, MemoryGuardLog, processTraceSink, type ConductCheckpointV1,
  type GuardDecision, type GuardEvent, type MandateV1, type PaymentAction,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { stepOpeningOf, type ReplayCheckpoint, type StepOpening, type StepWorld } from "@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay";
import { addSpan, createTrace, type TraceEvent } from "@fluxpointstudios/orynq-sdk-process-trace";

const COUNTERPARTIES = ["acme", "beta", "cafe"];
const EGRESS = ["api1", "api2", "api3"];

/** A mandate of `mandateId` capping USD at 9 per 4-second window, valid from 2 to 8, with three counterparties and three egress destinations. */
export function syntheticWorld(mandateId: Uint8Array): StepWorld {
  const mandate: MandateV1 = {
    schemaVersion: 1n, mandateId, principalDid: "did:key:z6MkhaXgB", agentDid: "did:key:z6MkjchhF", didFormatVersion: 0n,
    spendCap: { asset: "USD", amount: 9n, windowSeconds: 4n }, counterpartyAllowlistRoot: buildAllowlistRoot(COUNTERPARTIES),
    egressPolicy: { mode: 1n, allowlistRoot: buildAllowlistRoot(EGRESS) }, approvedMeasurementSetRoot: new Uint8Array(32),
    validityWindow: { notBefore: 2n, notAfter: 8n }, disclosurePolicy: { committeeId: "c", threshold: 1n, committeeSize: 1n },
  };
  return { mandate, counterparties: COUNTERPARTIES, egress: EGRESS };
}

export interface GuardedPayment {
  readonly action: PaymentAction;
  readonly decision: GuardDecision;
  readonly guardEvent: GuardEvent;
  readonly rollBefore: string;
  readonly rollAfter: string;
  readonly opening: StepOpening;
}

// midnight-prover's "cumulative" replay case: 4 USD to acme at 2 and 5 at 3 are approved, and 1 more at 3 is denied
// over the cap (verdict 4).
const PAYMENTS: readonly PaymentAction[] = [
  { kind: "payment", asset: "USD", amount: 4n, counterparty: "acme", timestamp: 2n },
  { kind: "payment", asset: "USD", amount: 5n, counterparty: "acme", timestamp: 3n },
  { kind: "payment", asset: "USD", amount: 1n, counterparty: "acme", timestamp: 3n },
];

/** The rehearsal's payments, enforced in order under `world` by one fresh guard at each payment's own time and traced from trace sequence 0. */
export async function guardedPayments(world: StepWorld): Promise<{ guardRunId: string; payments: GuardedPayment[] }> {
  const run = await createTrace({ agentId: "conduct-preprod" });
  run.nextSeq = 0;
  const sink = processTraceSink(run, addSpan(run, { name: "guard" }).id, "private");
  const log = new MemoryGuardLog();
  let traced: { guardEvent: GuardEvent; event: TraceEvent; rollBefore: string } | undefined;
  let clock = 0n;
  const guard = new MandateGuard({
    mandate: world.mandate, counterpartyAllowlist: world.counterparties, ...(world.egress === undefined ? {} : { egressAllowlist: world.egress }),
    history: "fresh", now: () => clock,
    onEvent: async (guardEvent, previous) => {
      const head = log.append(guardEvent, previous);
      const rollBefore = run.rollingHash;
      traced = { guardEvent, event: await sink(guardEvent), rollBefore };
      return head;
    },
  });
  const payments: GuardedPayment[] = [];
  for (const action of PAYMENTS) {
    clock = action.timestamp;
    traced = undefined;
    const priorSpent = guard.spentInWindow(action.timestamp);
    const decision = await guard.enforceAsync(action);
    if (traced === undefined) throw new Error("the guard recorded no event for a synthetic payment");
    const { guardEvent, event, rollBefore } = traced;
    payments.push({ action, decision, guardEvent, rollBefore, rollAfter: run.rollingHash, opening: stepOpeningOf({ action, event, rollBefore, priorSpent }, world) });
  }
  return { guardRunId: run.id, payments };
}

/** The labels the rehearsal's checkpoints carry beside their chain fields: preprod, the rehearsal provider and no measurement. */
export const rehearsalCheckpoint = (fields: Omit<ConductCheckpointV1, "network" | "provider" | "measurementDigest">): ConductCheckpointV1 =>
  ({ network: "preprod", provider: "orynq-conduct-rehearsal", measurementDigest: "00".repeat(32), ...fields });

/** The replay checkpoint that follows `previous` in its mandate's chain, from its end cursor, pinning `targets`. */
export const followingCheckpoint = (atoms: Uint8Array, previous: ConductCheckpointV1, targets: readonly Uint8Array[]): ReplayCheckpoint =>
  ({ atoms, height: previous.height + 1n, predecessor: conductCheckpointRoot(previous), start: previous.end, targets });
