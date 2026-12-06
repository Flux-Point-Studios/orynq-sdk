import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointFollows, conductCheckpointRoot, mandateAtomsCommitment, mandateCommitmentHex,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { followingCheckpoint, guardedPayments, rehearsalCheckpoint, syntheticWorld } from "../conduct-step.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("the rehearsal's guarded payments", () => {
  it("are two approvals and a denial over the cap, opened as st_pa, st_pa and st_pd4 from the trace's genesis under the mandate's atoms", async () => {
    const world = syntheticWorld(new Uint8Array(16).fill(7));
    const { payments } = await guardedPayments(world);
    expect(payments.map(p => [p.action.amount, p.action.timestamp, p.decision.allowed, p.opening.circuit])).toEqual([
      [4n, 2n, true, "st_pa"], [5n, 3n, true, "st_pa"], [1n, 3n, false, "st_pd4"],
    ]);
    payments.forEach(({ guardEvent, rollBefore, rollAfter, opening }, index) => {
      const { atoms, rollAfter: statedRoll, ...rest } = opening.statement;
      expect(hex(atoms as Uint8Array)).toBe(hex(mandateAtomsCommitment(world.mandate)));
      expect(hex(statedRoll as Uint8Array)).toBe(rollAfter);
      expect(opening.prevRollHex).toBe(rollBefore);
      expect(rest).toMatchObject({ windowIndex: 0n, priorSpent: [0n, 4n, 9n][index], verdict: [0n, 0n, 4n][index], dataSeq: guardEvent.seq, traceSeq: BigInt(index) });
      expect(guardEvent.seq).toBe(BigInt(index));
    });
    expect(payments[0]!.rollBefore).toBe(CONDUCT_GENESIS_CURSOR.traceRoot);
    expect(payments[1]!.rollBefore).toBe(payments[0]!.rollAfter);
    expect(payments[2]!.rollBefore).toBe(payments[1]!.rollAfter);
  });

  it("bind the mandate id into the steps' atoms", async () => {
    const [a, b] = await Promise.all([1, 2].map(fill => guardedPayments(syntheticWorld(new Uint8Array(16).fill(fill)))));
    expect(hex(a!.payments[0]!.opening.statement.atoms as Uint8Array)).not.toBe(hex(b!.payments[0]!.opening.statement.atoms as Uint8Array));
  });
});

describe("the rehearsal's checkpoints", () => {
  it("chain height 1, pinning the last two payments, to height 0 at its end", async () => {
    const world = syntheticWorld(new Uint8Array(16).fill(3));
    const { guardRunId, payments } = await guardedPayments(world);
    const atoms = payments[0]!.opening.statement.atoms as Uint8Array;
    const mandateCommitment = mandateCommitmentHex(world.mandate);
    const end = { ...CONDUCT_GENESIS_CURSOR, traceRoot: payments[0]!.rollAfter, nextGuardSequence: 1n, nextTraceSequence: 1n, spent: 4n, lastTimestamp: 2n, lastGuardClock: 2n };
    const c0 = rehearsalCheckpoint({
      guardRunId, contractAddress: "ab".repeat(32), mandateCommitment, height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR, end,
      verifierKeysDigest: "cd".repeat(32),
    });
    expect(c0).toMatchObject({ network: "preprod", guardRunId, measurementDigest: "00".repeat(32) });
    expect(conductCheckpointFollows(c0, null)).toBe(true);
    const next = followingCheckpoint(atoms, c0, payments.slice(1).map(p => p.opening.statement.rollAfter as Uint8Array));
    expect(next).toEqual({ atoms, height: 1n, predecessor: conductCheckpointRoot(c0), start: end, targets: [payments[1]!.opening.statement.rollAfter, payments[2]!.opening.statement.rollAfter] });
    const c1 = rehearsalCheckpoint({
      guardRunId, contractAddress: "ef".repeat(32), mandateCommitment, height: next.height, predecessorRoot: next.predecessor, start: next.start,
      end: { ...end, traceRoot: payments[2]!.rollAfter, nextGuardSequence: 3n, nextTraceSequence: 3n, spent: 9n, lastTimestamp: 3n, lastGuardClock: 3n },
      verifierKeysDigest: "cd".repeat(32),
    });
    expect(conductCheckpointFollows(c1, c0)).toBe(true);
  });
});
