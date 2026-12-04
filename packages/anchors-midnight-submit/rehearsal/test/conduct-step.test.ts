import { mandateAtomsCommitment } from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { guardedPayment, syntheticWorld } from "../conduct-step.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("the rehearsal's guarded payment", () => {
  it("is approved and opens as an st_pa step from the trace's genesis under the mandate's atoms", async () => {
    const world = syntheticWorld(new Uint8Array(16).fill(7));
    const { decision, guardEvent, rollBefore, rollAfter, opening } = await guardedPayment(world);
    expect(decision.allowed).toBe(true);
    expect(opening.circuit).toBe("st_pa");
    expect(opening.prevRollHex).toBe(rollBefore);
    const { atoms, rollAfter: statedRoll, ...rest } = opening.statement;
    expect(hex(atoms as Uint8Array)).toBe(hex(mandateAtomsCommitment(world.mandate)));
    expect(hex(statedRoll as Uint8Array)).toBe(rollAfter);
    expect(rest).toMatchObject({ windowIndex: 0n, priorSpent: 0n, verdict: 0n, dataSeq: guardEvent.seq, traceSeq: 0n });
  });

  it("binds the mandate id into the step's atoms", async () => {
    const [a, b] = await Promise.all([1, 2].map(fill => guardedPayment(syntheticWorld(new Uint8Array(16).fill(fill)))));
    expect(hex(a!.opening.statement.atoms as Uint8Array)).not.toBe(hex(b!.opening.statement.atoms as Uint8Array));
  });
});
