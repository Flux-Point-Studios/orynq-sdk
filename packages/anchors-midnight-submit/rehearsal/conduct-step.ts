// The PoAC rehearsal's synthetic mandate and its one guarded payment: a real MandateGuard enforces the payment, its
// sink records the guard event in a process trace, and the trace event is opened as a replay step. The values fit
// the replay's step profiles, which open one-digit timestamps and amounts.
import {
  buildAllowlistRoot, MandateGuard, MemoryGuardLog, processTraceSink, type GuardDecision, type GuardEvent, type MandateV1, type PaymentAction,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { stepOpeningOf, type StepOpening, type StepWorld } from "@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay";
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

/** A payment of 4 USD to acme at time 2, enforced under `world` by a fresh guard and traced from trace sequence 0. */
export async function guardedPayment(world: StepWorld): Promise<GuardedPayment> {
  const action: PaymentAction = { kind: "payment", asset: "USD", amount: 4n, counterparty: "acme", timestamp: 2n };
  const run = await createTrace({ agentId: "conduct-preprod" });
  run.nextSeq = 0;
  const sink = processTraceSink(run, addSpan(run, { name: "guard" }).id, "private");
  const log = new MemoryGuardLog();
  const traced: { guardEvent: GuardEvent; event: TraceEvent; rollBefore: string }[] = [];
  const guard = new MandateGuard({
    mandate: world.mandate, counterpartyAllowlist: world.counterparties, ...(world.egress === undefined ? {} : { egressAllowlist: world.egress }),
    history: "fresh", now: () => action.timestamp,
    onEvent: async (guardEvent, previous) => {
      const head = log.append(guardEvent, previous);
      const rollBefore = run.rollingHash;
      traced.push({ guardEvent, event: await sink(guardEvent), rollBefore });
      return head;
    },
  });
  const priorSpent = guard.spentInWindow(action.timestamp);
  const decision = await guard.enforceAsync(action);
  if (!decision.allowed) throw new Error("the guard refused the synthetic payment");
  if (traced.length !== 1) throw new Error(`the guard recorded ${traced.length} events for the synthetic payment`);
  const [{ guardEvent, event, rollBefore }] = traced as [(typeof traced)[number]];
  return { action, decision, guardEvent, rollBefore, rollAfter: run.rollingHash, opening: stepOpeningOf({ action, event, rollBefore, priorSpent }, world) };
}
