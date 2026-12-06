import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_REPLAY_V2, conductVerifierKeysDigest, mandateCommitmentV2Hex, type ConductCheckpointV2,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { genesisCheckpointV2, genesisCursorV2, replayCursorV2 } from "../../src/conduct-replay.js";
import { endorse, OPERATOR, PINNED_KEYS, readOf, ROSTER, signerOf, TRUST } from "./endorsing.js";
import { ASSERT_CALL, generatedSource, loadUnit } from "./harness.js";
import { stepWitnessFunctions } from "../../src/conduct/step-opening.js";
import {
  C2, deployReplay2, EMPTY_REFUSED, fixtureV2, mandateCall, NOW, REPLAY2_CASES, REPLAY2_CONSTRUCTOR_KILLS, REPLAY2_ENDORSER_KILLS, REPLAY2_EQUIVALENT_MUTANTS,
  REPLAY2_FIXTURE_KEYS, REPLAY2_MUTANTS, REPLAY2_UNIT, replay2Build, rollsOf, stepCalls, type Judged2,
} from "./replay2.js";
import { SALT } from "./steps2.js";

interface Mutant { readonly id: string; readonly file: string; readonly unit?: string; readonly zkir?: true; readonly zkirCircuits?: readonly string[]; readonly find: string }
const MUTANTS: readonly Mutant[] = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../circuits/conduct/mutants.json"), "utf8"));
const STATE = readFileSync(resolve(import.meta.dirname, "../../onchain/conduct-v2/state.compact"), "utf8");
const editOf = (m: Mutant) => ({ from: STATE.indexOf(m.find), to: STATE.indexOf(m.find) + m.find.length });
const STATE_MUTANTS = MUTANTS.filter(m => m.unit === "replay2" && m.file === "state2.compact");
const KILLABLE = REPLAY2_MUTANTS.filter(id => !REPLAY2_EQUIVALENT_MUTANTS.includes(id));

// The checks the compiled replay makes in its state circuits and its constructor: each generated assert, and each call of
// a generated circuit that asserts, itself or through a callee (as replay-mutants.test.ts counts them for v1).
function compiledChecks(js: string): { readonly count: number; readonly gadgets: readonly string[] } {
  const starts = [...js.matchAll(/^ {2}(?:get )?([A-Za-z_$][\w$]*)\(/gm)];
  const bodies = new Map<string, string>();
  starts.forEach((m, i) => bodies.set(m[1]!, (bodies.get(m[1]!) ?? "") + js.slice(m.index, starts[i + 1]?.index ?? js.length)));
  const calls = (body: string) => [...body.matchAll(/this\.(_\w+)\(/g)].map(m => m[1]!);
  const known = new Map<string, boolean>();
  const asserting = (name: string): boolean => {
    if (!known.has(name)) {
      known.set(name, false);
      const body = bodies.get(name);
      if (body === undefined) throw new Error(`the compiled replay calls ${name}, whose body was not found`);
      known.set(name, body.includes(ASSERT_CALL) || calls(body).some(asserting));
    }
    return known.get(name)!;
  };
  const sites = ["_advance2_0", "_openMandate2_0", "initialState"].map(name => {
    const body = bodies.get(name);
    if (body === undefined) throw new Error(`the compiled replay has no ${name}`);
    return body;
  });
  const gadgetCalls = sites.flatMap(calls).filter(callee => asserting(callee));
  return {
    count: sites.reduce((n, body) => n + body.split(ASSERT_CALL).length - 1, 0) + gadgetCalls.length,
    gadgets: [...new Set(gadgetCalls.map(callee => callee.replace(/^_(\w+)_\d+$/, "$1")))],
  };
}
const COMPILED = compiledChecks(generatedSource(REPLAY2_UNIT));
const CODE = STATE.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, comment => " ".repeat(comment.length));
const CHECKS = [...CODE.matchAll(new RegExp(String.raw`\b(?:${["assert", ...COMPILED.gadgets].join("|")})\s*\(`, "g"))].map(m => {
  const to = CODE.indexOf(";", m.index) + 1;
  return { line: STATE.slice(0, m.index).split("\n").length, text: STATE.slice(m.index, to).replace(/\s+/g, " "), from: m.index, to };
});

/** The JS judgment of a call: the ledger it writes, or the message of the contract's refusal. */
type Outcome = { readonly ledger: Record<string, unknown> } | { readonly refusal: string };

async function judgment(unit: string, c: Judged2): Promise<Outcome> {
  try {
    const { deployment, last, times } = await c.poise(unit);
    return { ledger: deployment.call(last, times.prover) };
  } catch (error) {
    if (error instanceof Error && error.name === "CompactError") return { refusal: error.message };
    throw error;
  }
}
const asExpected = (c: Judged2, o: Outcome) => (c.expected === "accepted" ? "ledger" in o : "refusal" in o && c.expected.test(o.refusal));
const killed = (control: Outcome, mutant: Outcome) =>
  "ledger" in control !== "ledger" in mutant || ("ledger" in control && "ledger" in mutant && !isDeepStrictEqual(control.ledger, mutant.ledger));

// The ZKIR judgment of `unit`'s constraints over the last call, from the state the unit's own JS reaches before it.
async function zkJudgment(c: Judged2, unit: string): Promise<Outcome> {
  const { deployment, last, times } = await c.poise(REPLAY2_UNIT);
  return deployment.zkCall(last, times, unit).then(ledger => ({ ledger }), (error: Error) => {
    if (/Failed direct assertion/.test(error.message)) return { refusal: error.message };
    throw error;
  });
}
const ZKIR_KILLS = Object.entries(REPLAY2_CASES).flatMap(([label, c]) => c.kills.filter(id => MUTANTS.find(m => m.id === id)?.zkir).map(id => [id, label, c] as const));

// The constructor's judgment of a genesis checkpoint whose target chain head is zero.
async function emptyConstruction(unit: string): Promise<string> {
  const { world } = await fixtureV2("cap-exact");
  const { Contract } = await loadUnit(unit) as unknown as { Contract: new (w: object) => { initialState(...args: unknown[]): unknown } };
  const start = genesisCursorV2(SALT);
  try {
    new Contract(stepWitnessFunctions({})).initialState(runtime.createConstructorContext(undefined, "00".repeat(32)), C2(world.mandate), 0n, Buffer.from(CONDUCT_CHAIN_GENESIS_ROOT, "hex"),
      { traceRoot: Buffer.from(start.traceRoot, "hex"), nextGuardSequence: 0n, nextTraceSequence: 0n, state: Buffer.from(start.state, "hex") }, new Uint8Array(32));
    return "constructed";
  } catch (error) {
    if (error instanceof Error && error.name === "CompactError") return error.message;
    throw error;
  }
}

// An endorser pinning the replay2 unit's build judges the honest genesis checkpoint of `unit`'s deployment.
async function endorsement(unit: string): Promise<string> {
  const { world, openings } = await fixtureV2("cumulative");
  const deployment = await deployReplay2(genesisCheckpointV2(C2(world.mandate), SALT, rollsOf(openings)), unit);
  deployment.call(mandateCall(world.mandate), NOW);
  for (const call of stepCalls(openings)) deployment.call(call, NOW);
  const identity = mandateCommitmentV2Hex(world.mandate);
  const checkpoint: ConductCheckpointV2 = {
    generation: CONDUCT_REPLAY_V2, network: "undeployed", contractAddress: deployment.address, provider: "local", guardRunId: "replay2-mutants", mandateCommitment: identity,
    height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: genesisCursorV2(SALT), end: replayCursorV2(deployment.ledger()),
    verifierKeysDigest: conductVerifierKeysDigest(REPLAY2_FIXTURE_KEYS), measurementDigest: "66".repeat(32),
  };
  const endorser = Object.assign(signerOf(ROSTER[0]!), {
    verifierKeysDigest: PINNED_KEYS, verifierKeysDigestV2: conductVerifierKeysDigest(REPLAY2_FIXTURE_KEYS),
    trustSchedule: [{ network: "undeployed", trust: TRUST, mandates: { [identity]: OPERATOR.publicKey }, ended: {} }],
  });
  return endorse(await replay2Build(), endorser, checkpoint, readOf(world.mandate, deployment)).then(() => "signed", (error: Error) => error.message);
}

describe("the replay2 discrimination mutants are killed, with the compiled unit as the control in the same test", () => {
  it("registers a mutant that drops or weakens each check of the v2 replay contract", () => {
    expect(CHECKS.length, "checks found in state2.compact against the compiled replay's").toBe(COMPILED.count);
    const unmutated = CHECKS.filter(c => !STATE_MUTANTS.some(m => KILLABLE.includes(m.id) && editOf(m).from < c.to && editOf(m).to > c.from));
    expect(unmutated.map(c => `state2.compact:${c.line} ${c.text}`)).toEqual([]);
  });

  it("compiles every mutant of a state circuit to ZKIR, where its kill is checked too", () => {
    const circuits = STATE.indexOf("circuit openMandate2(");
    expect(STATE_MUTANTS.filter(m => editOf(m).from > circuits && m.zkir !== true).map(m => m.id)).toEqual([]);
  });

  it("names a kill for exactly the replay2 mutants in mutants.json", () => {
    expect(MUTANTS.filter(m => m.unit === "replay2").map(m => m.id).sort()).toEqual([...REPLAY2_MUTANTS].sort());
    expect([...new Set(ZKIR_KILLS.map(([id]) => id))].sort()).toEqual(MUTANTS.filter(m => m.unit === "replay2" && m.zkir && KILLABLE.includes(m.id)).map(m => m.id).sort());
  });

  // compile-conduct mock-compiles a mutant that names "zkirCircuits" in those circuits alone, so they must be exactly the
  // circuits its ZKIR kills run.
  it("names for each mutant checked at ZKIR exactly the circuits its ZKIR kills run", async () => {
    const run = new Map<string, Set<string>>();
    for (const [id, , c] of ZKIR_KILLS) run.set(id, (run.get(id) ?? new Set()).add((await c.poise(REPLAY2_UNIT)).last.circuit));
    for (const m of MUTANTS.filter(x => x.unit === "replay2" && x.zkir)) expect([...m.zkirCircuits ?? []].sort(), m.id).toEqual([...run.get(m.id) ?? []].sort());
  });

  it.each(Object.entries(REPLAY2_CASES).flatMap(([label, c]) => c.kills.map(id => [id, label, c] as const)))("%s: %s", async (id, _label, c) => {
    const control = await judgment(REPLAY2_UNIT, c);
    expect(asExpected(c, control), "control").toBe(true);
    const mutant = await judgment(`mutants/${id}`, c);
    expect(killed(control, mutant), `mutant ${id} survived: ${"refusal" in mutant ? mutant.refusal : "accepted"}`).toBe(true);
  });

  // A refused case is killed at ZKIR only by the mutant's own constraints accepting the call the unit's refuse.
  it.each(ZKIR_KILLS)("%s at ZKIR: %s", async (id, _label, c) => {
    const control = await zkJudgment(c, REPLAY2_UNIT);
    expect("ledger" in control, "control").toBe(c.expected === "accepted");
    const mutant = await zkJudgment(c, `mutants/${id}`);
    if (c.expected !== "accepted") expect("ledger" in mutant, `mutant ${id}'s constraints refuse the call too`).toBe(true);
    expect(killed(control, mutant), `mutant ${id} survived at ZKIR`).toBe(true);
  });

  it.each(REPLAY2_CONSTRUCTOR_KILLS)("%s: the constructor refuses a checkpoint with no target, and the mutant's constructs it", async id => {
    expect(await emptyConstruction(REPLAY2_UNIT), "control").toMatch(EMPTY_REFUSED);
    expect(await emptyConstruction(`mutants/${id}`), `mutant ${id} survived`).toBe("constructed");
  });

  it.each(REPLAY2_ENDORSER_KILLS)("%s: an endorser signs the honest checkpoint the unit replays, and refuses the mutant's", async id => {
    expect(await endorsement(REPLAY2_UNIT), "control").toBe("signed");
    expect(await endorsement(`mutants/${id}`), `mutant ${id} survived`).toMatch(/deploy state is not what the pinned replay constructor deploys/);
  });
});
