import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as ledger from "@midnightntwrk/ledger-v8";
import { verifyRollingHash } from "@fluxpointstudios/orynq-sdk-process-trace";
import { describe, expect, it } from "vitest";
import { loadUnit, prepareStatefulCheck } from "./harness.js";
import { runCase, STEP_FIXTURE, stepOpeningOf, stepWitnessFunctions, worldOf } from "./steps.js";

const compileUnit = "replay";
type Opening = ReturnType<typeof stepOpeningOf>;

async function fixture(name: string, pin: "honest" | "wrong-root" | "wrong-mandate" = "honest") {
  const example = STEP_FIXTURE.cases.find(entry => entry.name === name)!;
  const events = await runCase(example, 0);
  expect(await verifyRollingHash(events.map(event => event.event), events.at(-1)!.rollAfter)).toBe(true);
  const openings = events.map(event => stepOpeningOf(event, worldOf(example)));
  const statement = openings[0].statement;
  const roots = openings.map(opening => opening.statement.rollAfter);
  while (roots.length < 3) roots.push(new Uint8Array(32));
  if (pin === "wrong-root") roots[0] = new Uint8Array(32);
  const module = await loadUnit(compileUnit);
  const coin = ledger.sampleCoinPublicKey();
  const contract = new module.Contract(stepWitnessFunctions(openings[0].witnesses));
  const initial = (contract.initialState as (...args: unknown[]) => ReturnType<typeof contract.initialState>)(
    runtime.createConstructorContext(undefined, coin), pin === "wrong-mandate" ? new Uint8Array(32) : statement.atoms, statement.prevRollHex, roots, BigInt(openings.length),
  );
  const state = ledger.ContractState.deserialize(initial.currentContractState.serialize());
  const address = new ledger.ContractDeploy(state).address;
  const context = runtime.createCircuitContext(address, coin, initial.currentContractState as never, undefined);
  const apply = (opening: Opening, previous: unknown, override = {}) => {
    const circuit = new module.Contract(stepWitnessFunctions(opening.witnesses)).circuits[opening.circuit];
    const result = circuit(previous, { ...opening.statement, ...override });
    const ledgerState = result.context.currentQueryContext.state;
    const prior = ledger.ContractState.deserialize(state.serialize());
    prior.data = new ledger.ChargedState(ledger.StateValue.decode(ledgerState.state.encode()));
    return { next: result.context, state: module.ledger(ledgerState), prior };
  };
  const prove = async (opening: Opening, before: ledger.ContractState, override = {}) =>
    (await prepareStatefulCheck(compileUnit, opening.circuit, stepWitnessFunctions(opening.witnesses),
      [{ ...opening.statement, ...override }], before, address, coin)).check();
  return { openings, context, apply, prove, state };
}

describe("conduct v1 checkpoint replay", () => {
  it("links payments and preserves spend on a denial", async () => {
    const { openings, context, apply } = await fixture("cumulative");
    const first = apply(openings[0], context);
    expect(first.state.nextSequence).toBe(1n);
    const second = apply(openings[1], first.next);
    const final = apply(openings[2], second.next);
    expect(final.state.spent).toBe(second.state.spent);
    expect(final.state.complete).toBe(true);
    expect(() => apply(openings[2], final.next)).toThrow(/complete/);
  });

  it("refuses caller-supplied prior spend, skipped events and replay", async () => {
    const { openings, context, apply } = await fixture("cumulative");
    expect(() => apply(openings[1], context)).toThrow();
    const first = apply(openings[0], context);
    expect(() => apply(openings[1], first.next, { priorSpent: 0n })).toThrow(/prior spend/);
    expect(() => apply(openings[0], first.next)).toThrow();
  });

  it("reports a missing membership opening as unprovable", async () => {
    const example = STEP_FIXTURE.cases.find(entry => entry.name === "counterparty miss")!;
    const [event] = await runCase(example, 0);
    expect(() => stepOpeningOf(event, worldOf(example))).toThrow(/non-membership not provable/);
  });

  it("proves an egress without charging spend", async () => {
    const { openings, context, apply } = await fixture("egress allowed");
    const result = apply(openings[0], context);
    expect(result.state.spent).toBe(0n);
    expect(result.state.complete).toBe(true);
  });
});

describe("compiled checkpoint constraints", () => {
  it("checks the honest transition and refuses false-zero spend with JS guards stripped", async () => {
    const { openings, context, apply, prove } = await fixture("cumulative");
    const first = apply(openings[0], context);
    const honest = await prove(openings[1], first.prior);
    expect(honest.spent).toBeGreaterThan(first.state.spent as bigint);
    await expect(prove(openings[1], first.prior, { priorSpent: 0n })).rejects.toThrow(/Failed direct assertion/);
  }, 60_000);

  it.each(["wrong-root", "wrong-mandate"] as const)("refuses a genuine event under a different pinned %s", async pin => {
    const { openings, context, apply, state, prove } = await fixture("egress allowed", pin);
    expect(() => apply(openings[0], context)).toThrow(/checkpoint|mandate/);
    await expect(prove(openings[0], state)).rejects.toThrow(/Failed direct assertion/);
  }, 60_000);

  it("starts a fresh spend accumulator at a later window", async () => {
    const { openings, context, apply } = await fixture("window edge");
    const first = apply(openings[0], context);
    const denied = apply(openings[1], first.next);
    const later = apply(openings[2], denied.next);
    expect(denied.state.spent).toBe(first.state.spent);
    expect(later.state.windowIndex).toBeGreaterThan(denied.state.windowIndex as bigint);
    expect(later.state.complete).toBe(true);
  });
});
