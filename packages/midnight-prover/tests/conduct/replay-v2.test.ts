import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L8 from "@midnightntwrk/ledger-v8";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_REPLAY_V2, conductVerifierKeysDigest, mandateAtomsCommitmentV2, mandateCommitment, mandateCommitmentV2Hex,
  type ConductCheckpointV2, type MandateV2,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import {
  genesisCheckpointV2, genesisCursorV2, newReplaySalt, replayCursorV2, replayDeployStateV2, replayStepV2, stepOutcomeV2, zeroStateV2, type ReplayModuleV2,
} from "../../src/conduct-replay.js";
import { REPLAY_V2_STEPS, stateCommitmentV2 } from "../../scripts/conduct/template.mjs";
import { endorse, OPERATOR, PINNED_KEYS, readOf, ROSTER, signerOf, TRUST } from "./endorsing.js";
import { loadUnit } from "./harness.js";
import { stepWitnessFunctions } from "../../src/conduct/step-opening.js";
import { deployState, REPLAY_FIXTURE_KEYS } from "./replay.js";
import {
  AT_NOW, BOUND, C2, deployReplay2, fixtureV2, genesisOf, handPayments, inOneCheckpoint, mandateCall, NOW, poised, REPLAY2_CASES, REPLAY2_FIXTURE_KEYS,
  REPLAY2_UNIT, replay2Build, rollsOf, stepCalls, withState,
} from "./replay2.js";
import { runCaseV2, SALT, traceWorldV2, v2World } from "./steps2.js";
import { STEP_FIXTURE, worldOf } from "./steps.js";

const UNPROVABLE = [5, 7];
const CASES = STEP_FIXTURE.cases;
// The fixture cases whose every step a v2 class proves.
const PROVABLE = await Promise.all(CASES.map(async c => ({ c, steps: await runCaseV2(c) })));
const wholly = PROVABLE.filter(({ steps }) => steps.every(step => !UNPROVABLE.includes(step.verdict)));

describe("the v2 replay judges every call sequence in its JS and in its compiled constraints", () => {
  it.each(Object.entries(REPLAY2_CASES))("%s", async (_label, c) => {
    const { deployment, last, times } = await c.poise(REPLAY2_UNIT);
    if (c.expected === "accepted") {
      const checked = await deployment.zkCall(last, times);
      expect(deployment.call(last, times.prover)).toEqual(checked);
    } else {
      await expect(deployment.zkCall(last, times)).rejects.toThrow(/Failed direct assertion|failed/);
      expect(() => deployment.call(last, times.prover)).toThrow(c.expected);
    }
  });

  it("a step proved at a fresh block time is refused by a ledger whose block time has not passed the step's bound", async () => {
    const { world, openings } = await fixtureV2("cap-exact");
    const [step] = stepCalls(openings);
    const at = async (ledger: bigint) => (await poised(REPLAY2_UNIT, genesisOf(world, rollsOf(openings)), [mandateCall(world.mandate)], step!)).deployment.zkCall(step!, { prover: NOW, ledger });
    await expect(at(BOUND)).resolves.toMatchObject({ complete: true });
    await expect(at(BOUND - 1n)).rejects.toThrow();
  });

  it("refuses at construction a checkpoint that commits no target", async () => {
    const { world } = await fixtureV2("cap-exact");
    const { Contract } = await loadUnit(REPLAY2_UNIT) as unknown as { Contract: new (w: object) => { initialState(...args: unknown[]): unknown } };
    const start = genesisCursorV2(SALT);
    const construct = (head: Uint8Array) => new Contract(stepWitnessFunctions({})).initialState(runtime.createConstructorContext(undefined, "00".repeat(32)), C2(world.mandate), 0n,
      Buffer.from(CONDUCT_CHAIN_GENESIS_ROOT, "hex"), { traceRoot: Buffer.from(start.traceRoot, "hex"), nextGuardSequence: 0n, nextTraceSequence: 0n, state: Buffer.from(start.state, "hex") }, head);
    expect(() => construct(new Uint8Array(32))).toThrow(/checkpoint holds no target/);
    expect(() => construct(new Uint8Array(32).fill(1))).not.toThrow();
  });
});

describe("every v2 step class replays its guard's honest chain, from the opening of the mandate whose C2 the checkpoint seals", () => {
  it.each(wholly.map(({ c }) => [c.name] as const))("%s: the replay accepts each step in JS and its last step's compiled constraints write the same ledger", async name => {
    const { world, openings } = await fixtureV2(name);
    const { deployment, last } = await inOneCheckpoint(REPLAY2_UNIT, world, openings);
    const checked = await deployment.zkCall(last, AT_NOW);
    const held = deployment.call(last, NOW);
    expect(held).toEqual(checked);
    expect(held.complete).toBe(true);
    expect(Buffer.from(held.state as Uint8Array)).toEqual(Buffer.from(stateCommitmentV2(openings.at(-1)!.next)));
    expect(replayCursorV2(held).nextGuardSequence).toBe(BigInt(openings.length));
  });

  it("the honest chains use every compiled v2 step class", async () => {
    const used = new Set((await Promise.all(wholly.map(({ c }) => fixtureV2(c.name)))).flatMap(({ openings }) => openings.map(o => o.circuit)));
    expect([...used].sort()).toEqual([...REPLAY_V2_STEPS].sort());
  });

  it("the mandate opening seals K2 from the mandate's bytes, the K2 every step carries, under the C2 it opens", async () => {
    const { world, openings } = await fixtureV2("cumulative");
    const opening = mandateCall(world.mandate);
    const [statement] = opening.args as [{ commitment: Uint8Array; atoms: Uint8Array }];
    expect(Buffer.from(statement.commitment).toString("hex")).toBe(mandateCommitmentV2Hex(world.mandate));
    expect(statement.atoms).toEqual(mandateAtomsCommitmentV2(world.mandate));
    for (const o of openings) expect(o.statement.atoms).toEqual(statement.atoms);
    const deployment = await deployReplay2(genesisOf(world, rollsOf(openings)));
    const checked = await deployment.zkCall(opening, AT_NOW);
    expect(deployment.call(opening, NOW)).toEqual(checked);
    expect(checked.atoms).toEqual(mandateAtomsCommitmentV2(world.mandate));
    expect(checked.mandate).toEqual(C2(world.mandate));
    expect(Buffer.from(checked.mandate as Uint8Array).equals(Buffer.from(mandateCommitment(world.mandate)))).toBe(false);
  });
});

describe("each traced v2 guard event has a typed outcome", () => {
  const link = { rest: new Uint8Array(32), clockBound: BOUND };

  it.each(CASES.map(c => [c.name, c] as const))("%s: proved for an approval, deny(code) for a provable denial, unprovable for non-membership", async (_name, c) => {
    const world = v2World(worldOf(c));
    for (const step of PROVABLE.find(entry => entry.c === c)!.steps) {
      const outcome = stepOutcomeV2(step, world, step.state, link);
      if (UNPROVABLE.includes(step.verdict)) expect(outcome).toEqual({ kind: "unprovable", reason: "non-membership", code: step.verdict });
      else if (step.verdict === 0) expect(outcome).toMatchObject({ kind: "proved", call: { circuit: expect.stringMatching(/^st2_/) } });
      else expect(outcome).toMatchObject({ kind: "deny", code: step.verdict });
    }
  });

  it("unavailable when no compiled class holds the event, or its guard clock is later than the bound", async () => {
    const c = CASES.find(entry => entry.name === "cap-exact")!;
    const world = (await fixtureV2(c.name)).world;
    const [step] = await runCaseV2(c);
    const [late] = await traceWorldV2(worldOf(c), [{ action: step!.action }], 10);
    expect(stepOutcomeV2(late!, world, late!.state, link)).toMatchObject({ kind: "unavailable", reason: "no-compiled-class", detail: expect.stringMatching(/^NO_COMPILED_CLASS: /) });
    expect(stepOutcomeV2(step!, world, step!.state, { ...link, clockBound: 1n })).toMatchObject({ kind: "unavailable", reason: "chain-time" });
  });

  it("run against the replay: proved with the ledger it leaves, or unavailable for a stale chain time, a fork or a uint64 overflow", async () => {
    const module = await loadUnit(REPLAY2_UNIT) as unknown as ReplayModuleV2;
    // The case's last call as the outcome stepOutcomeV2 gives it, run against the replay the case poised.
    const judged = async (label: string, blockTime = NOW) => {
      const { deployment, last } = await REPLAY2_CASES[label]!.poise(REPLAY2_UNIT);
      const [statement] = last.args as [{ verdict: bigint }];
      const outcome = statement.verdict === 0n ? { kind: "proved" as const, call: last, opening: undefined as never } : { kind: "deny" as const, code: Number(statement.verdict) as 4, call: last, opening: undefined as never };
      const value = runtime.StateValue.decode(L8.ContractState.deserialize(deployment.contractState()).data.state.encode() as never);
      return replayStepV2(module, deployment.address, value, blockTime, outcome);
    };
    expect(await judged("an honest chain of two approvals and a denial 4 in one window")).toMatchObject({ kind: "deny", code: 4, after: { complete: true } });
    expect(await judged("an honest chain of two approvals and a denial 4 in one window", BOUND - 1n)).toMatchObject({ kind: "unavailable", reason: "chain-time" });
    expect(await judged("a step whose stateIn is the start state, after a step moved the state: a fork from one stateIn")).toMatchObject({ kind: "unavailable", reason: "refused", detail: expect.stringMatching(/state does not continue/) });
    expect(await judged("a guard sequence at 2^64-1, whose successor overflows the replay's uint64")).toMatchObject({ kind: "unavailable", reason: "refused" });
  });
});

describe("a v2 run's salt comes from the CSPRNG and hides its zero state", () => {
  it("each salt is 32 fresh bytes, and the genesis state commitment differs per salt", () => {
    const salts = Array.from({ length: 4 }, newReplaySalt);
    for (const salt of salts) expect(salt).toHaveLength(32);
    expect(new Set(salts.map(salt => Buffer.from(salt).toString("hex"))).size).toBe(4);
    expect(new Set(salts.map(salt => genesisCursorV2(salt).state)).size).toBe(4);
    expect(genesisCursorV2(salts[0]!).state).toBe(Buffer.from(stateCommitmentV2(zeroStateV2(salts[0]!))).toString("hex"));
  });
});

describe("the endorser dispatches by generation: v2 checkpoints under the pinned v2 build, never under v1 keys", () => {
  const V2_KEYS = conductVerifierKeysDigest(REPLAY2_FIXTURE_KEYS);
  const scheduleV2 = (mandate: MandateV2, identity = mandateCommitmentV2Hex(mandate)) => [{ network: "undeployed", trust: TRUST, mandates: { [identity]: OPERATOR.publicKey }, ended: {} }];
  const endorserV2 = (mandate: MandateV2, pins: { v2?: string } = { v2: V2_KEYS }, identity?: string) =>
    Object.assign(signerOf(ROSTER[0]!), { verifierKeysDigest: PINNED_KEYS, ...(pins.v2 === undefined ? {} : { verifierKeysDigestV2: pins.v2 }), trustSchedule: scheduleV2(mandate, identity) });

  // The honest genesis checkpoint of the cumulative chain, deployed from `keys` and replayed in JS.
  async function replayed(keys = REPLAY2_FIXTURE_KEYS) {
    const { world, openings } = await fixtureV2("cumulative");
    const build = await replay2Build(REPLAY2_UNIT, keys);
    const deployment = await deployState(replayDeployStateV2(8, build, genesisCheckpointV2(C2(world.mandate), SALT, rollsOf(openings))), REPLAY2_UNIT);
    deployment.call(mandateCall(world.mandate), NOW);
    for (const call of stepCalls(openings)) deployment.call(call, NOW);
    const checkpoint = (identity = mandateCommitmentV2Hex(world.mandate)): ConductCheckpointV2 => ({
      generation: CONDUCT_REPLAY_V2, network: "undeployed", contractAddress: deployment.address, provider: "local", guardRunId: "replay-v2", mandateCommitment: identity,
      height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: genesisCursorV2(SALT), end: replayCursorV2(deployment.ledger()),
      verifierKeysDigest: conductVerifierKeysDigest(keys), measurementDigest: "66".repeat(32),
    });
    return { world, build, deployment, checkpoint };
  }
  const outcome = (p: Promise<unknown>) => p.then(() => "signed", (error: Error) => error.message);

  it("signs the honest v2 checkpoint", async () => {
    const { world, build, deployment, checkpoint } = await replayed();
    expect(await outcome(endorse(build, endorserV2(world.mandate), checkpoint(), readOf(world.mandate, deployment)))).toBe("signed");
  });

  it("refuses a v2 checkpoint whose build carries the v1 replay's keys, though the endorser pins those keys for v1", async () => {
    const { world, build, deployment, checkpoint } = await replayed(REPLAY_FIXTURE_KEYS);
    expect(conductVerifierKeysDigest(build.verifierKeys)).toBe(PINNED_KEYS);
    expect(await outcome(endorse(build, endorserV2(world.mandate), checkpoint(), readOf(world.mandate, deployment)))).toBe("The replay build's verifier keys are not the pinned ones");
  });

  it("refuses every v2 checkpoint at an endorser that pins no v2 build", async () => {
    const { world, build, deployment, checkpoint } = await replayed();
    expect(await outcome(endorse(build, endorserV2(world.mandate, {}), checkpoint(), readOf(world.mandate, deployment)))).toBe("The endorser pins no replay build of the checkpoint's generation");
  });

  it("refuses a checkpoint that names the mandate by C, and the evidence of a second mandate that shares C", async () => {
    const { world, build, deployment, checkpoint } = await replayed();
    const c = Buffer.from(mandateCommitment(world.mandate)).toString("hex");
    expect(await outcome(endorse(build, endorserV2(world.mandate, undefined, c), checkpoint(c), readOf(world.mandate, deployment)))).toBe("The mandate given is not the one the checkpoint names");
    const shared = { ...world.mandate, counterpartyAllowlistRootV2: Uint8Array.from(world.mandate.counterpartyAllowlistRootV2, (b, i) => (i === 0 ? b ^ 1 : b)) };
    expect(await outcome(endorse(build, endorserV2(world.mandate), checkpoint(), readOf(shared, deployment)))).toBe("The mandate given is not the one the checkpoint names");
  });

  it("refuses a deployment whose replay never reached its end: the mandate opened, no step replayed", async () => {
    const { world, openings } = await fixtureV2("cumulative");
    const { build, checkpoint } = await replayed();
    const partial = await deployReplay2(genesisCheckpointV2(C2(world.mandate), SALT, rollsOf(openings)));
    partial.call(mandateCall(world.mandate), NOW);
    const { contractAddress: _address, ...rest } = checkpoint();
    expect(await outcome(endorse(build, endorserV2(world.mandate), { ...rest, contractAddress: partial.address }, readOf(world.mandate, partial))))
      .toBe("The contract does not hold the checkpoint's completed replay at its end cursor");
  });
});

describe("the hand-built traces the refusal cases use", () => {
  it("chain each opening's stateIn to the stateOut before it, and withState forks from another state", async () => {
    const { world } = await fixtureV2("cap-exact");
    const openings = await handPayments(world, [{ seq: 0n, at: 2n, amount: 1n }, { seq: 1n, at: 3n, amount: 1n }]);
    expect(openings[1]!.statement.stateIn).toEqual(openings[0]!.statement.stateOut);
    expect(withState(openings[1]!, zeroStateV2(SALT)).statement.stateIn).toEqual(openings[0]!.statement.stateIn);
  });
});
