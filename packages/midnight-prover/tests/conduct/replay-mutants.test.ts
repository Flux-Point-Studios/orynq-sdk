import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductVerifierKeysDigest, mandateCommitmentHex, type ConductReplayCursor,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { endorseReplayCheckpoint, replayCursor } from "../../src/conduct-replay.js";
import {
  deployReplay, genesisCheckpoint, REPLAY_FIXTURE_KEYS, REPLAY_MUTANTS, replayBuild, tracedPayments, type RecordedPayment, type ReplayDeployment,
} from "./replay.js";
import { runCase, STEP_FIXTURE, stepOpeningOf, worldOf, type StepOpening } from "./steps.js";

const cumulative = STEP_FIXTURE.cases.find(c => c.name === "cumulative")!;
// Cap 9 in windows of 4 s.
const world = worldOf(cumulative);
const pay = (seq: bigint, at: bigint, amount: bigint, priorSpent: bigint, extra: Partial<RecordedPayment> = {}): RecordedPayment => ({ seq, at, amount, priorSpent, ...extra });

/** A replay poised before its last step: the deployment, with every earlier step accepted in JS, and that step. */
interface Poised { readonly deployment: ReplayDeployment; readonly last: StepOpening }

// The first of `payments` opens a checkpoint at the genesis cursor; the rest follow in it.
async function inOneCheckpoint(unit: string, payments: readonly RecordedPayment[]): Promise<Poised> {
  const openings = await tracedPayments(world, payments);
  const deployment = await deployReplay(genesisCheckpoint(openings[0]!.statement.atoms as Uint8Array, openings.map(o => o.statement.rollAfter as Uint8Array)), unit);
  for (const o of openings.slice(0, -1)) deployment.js(o);
  return { deployment, last: openings.at(-1)! };
}

// The first `split` openings replay in a genesis checkpoint; the next one opens a second checkpoint at its end cursor.
async function acrossCheckpoints(unit: string, openings: readonly StepOpening[], split: number, start: (end: ConductReplayCursor) => ConductReplayCursor = end => end): Promise<Poised> {
  const atoms = openings[0]!.statement.atoms as Uint8Array;
  const first = await deployReplay(genesisCheckpoint(atoms, openings.slice(0, split).map(o => o.statement.rollAfter as Uint8Array)), unit);
  for (const o of openings.slice(0, split)) first.js(o);
  const last = openings[split]!;
  const deployment = await deployReplay({ atoms, height: 1n, predecessor: "ee".repeat(32), start: start(replayCursor(first.ledger())), targets: [last.statement.rollAfter as Uint8Array] }, unit);
  return { deployment, last };
}

interface Judged {
  /** The replay mutants this case's judgment kills. */
  readonly kills: readonly string[];
  /** The refusal the replay unit gives the last step, or "accepted". */
  readonly expected: RegExp | "accepted";
  poise(unit: string): Promise<Poised>;
}

// Each sequence a real guard never writes, and an honest continuation, with how the replay must judge its last step.
const CASES: Readonly<Record<string, Judged>> = {
  "a trace sequence below the last one": {
    kills: ["replay_trace_unordered"], expected: /trace sequence must advance/,
    poise: unit => inOneCheckpoint(unit, [pay(0n, 2n, 1n, 0n, { traceSeq: 5 }), pay(1n, 3n, 1n, 1n, { traceSeq: 2 })]),
  },
  "an action clock before the last one, in the same window, at the same guard clock": {
    kills: ["replay_clock_unordered"], expected: /clock moved backwards/,
    poise: unit => inOneCheckpoint(unit, [pay(0n, 3n, 1n, 0n), pay(1n, 2n, 1n, 1n, { enforcedAt: 3n })]),
  },
  "a guard clock before the last one, at the same action time": {
    kills: ["replay_guard_clock_unordered"], expected: /clock moved backwards/,
    poise: unit => inOneCheckpoint(unit, [pay(0n, 2n, 1n, 0n, { enforcedAt: 3n }), pay(1n, 2n, 1n, 1n)]),
  },
  // RT-253: 5 at 2 s and 5 at 3 s are both in window 0, against a cap of 9.
  "window 0 revisited after window 1, with its spend restarted": {
    kills: [], expected: /clock moved backwards/,
    poise: unit => inOneCheckpoint(unit, [pay(0n, 2n, 5n, 0n), pay(1n, 5n, 1n, 0n), pay(2n, 3n, 5n, 0n)]),
  },
  "a window below the start cursor's, with no clock moving backwards": {
    kills: ["replay_window_unordered"], expected: /window moved backwards/,
    poise: async unit => {
      const [o] = await tracedPayments(world, [pay(0n, 3n, 5n, 0n)]);
      const deployment = await deployReplay({ atoms: o!.statement.atoms as Uint8Array, height: 1n, predecessor: "ee".repeat(32),
        start: { ...CONDUCT_GENESIS_CURSOR, windowIndex: 1n }, targets: [o!.statement.rollAfter as Uint8Array] }, unit);
      return { deployment, last: o! };
    },
  },
  "an over-cap approval stated at a zero prior spend after the predecessor's 5": {
    kills: ["replay_start_spend_dropped"], expected: /prior spend/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 2n, 5n, 0n), pay(1n, 3n, 5n, 0n)]), 1),
  },
  "a restarted guard log's sequence 0 within the cap, after the predecessor's sequence 0": {
    kills: ["replay_start_sequence_dropped"], expected: /noncontiguous guard sequence/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 2n, 4n, 0n), pay(0n, 3n, 1n, 4n)]), 1),
  },
  "a trace sequence below the predecessor's last one": {
    kills: ["replay_start_trace_floor_dropped"], expected: /trace sequence must advance/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 2n, 1n, 0n, { traceSeq: 5 }), pay(1n, 3n, 1n, 1n, { traceSeq: 2 })]), 1),
  },
  "an over-cap approval stated at a zero prior spend in the predecessor's window 1": {
    kills: ["replay_start_window_dropped"], expected: /prior spend/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 5n, 5n, 0n), pay(1n, 6n, 5n, 0n)]), 1),
  },
  "an action clock before the predecessor's last one, at the same guard clock": {
    kills: ["replay_start_clock_dropped"], expected: /clock moved backwards/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 3n, 1n, 0n), pay(1n, 2n, 1n, 1n, { enforcedAt: 3n })]), 1),
  },
  "a guard clock before the predecessor's last one": {
    kills: ["replay_start_guard_clock_dropped"], expected: /clock moved backwards/,
    poise: async unit => acrossCheckpoints(unit, await tracedPayments(world, [pay(0n, 2n, 1n, 0n, { enforcedAt: 3n }), pay(1n, 2n, 1n, 1n)]), 1),
  },
  "the honest continuation of a split fixture": {
    kills: ["replay_start_root_dropped"], expected: "accepted",
    poise: async unit => acrossCheckpoints(unit, (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)), 1),
  },
};

// The refusal an endorser holding the pinned replay build gives the honest genesis checkpoint of `unit`'s deployment, as it
// reads that deployment; "signed" where it signs.
async function endorsement(unit: string): Promise<string> {
  const [o] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
  const deployment = await deployReplay(genesisCheckpoint(o.statement.atoms as Uint8Array, [o.statement.rollAfter as Uint8Array]), unit);
  deployment.js(o);
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 1)]) });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const verifierKeysDigest = conductVerifierKeysDigest(REPLAY_FIXTURE_KEYS);
  const checkpoint = {
    network: "undeployed", contractAddress: deployment.address, provider: "local", guardRunId: "replay-mutants", mandateCommitment: mandateCommitmentHex(world.mandate),
    height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR, end: replayCursor(deployment.ledger()), verifierKeysDigest,
    measurementDigest: "66".repeat(32),
  };
  const endorser = { publicKey, verifierKeysDigest, claim: (_position: string, root: string) => root, sign: (digest: Uint8Array) => new Uint8Array(sign(null, digest, privateKey)) };
  const evidence = { mandate: world.mandate, ledger: deployment.ledgerVersion, deployTransaction: deployment.deployTransaction, contractState: deployment.contractState(), predecessor: null };
  return endorseReplayCheckpoint(endorser, checkpoint, { publicKeys: [publicKey], threshold: 1 }, await replayBuild(), evidence).then(() => "signed", (error: Error) => error.message);
}

// The replay mutants whose kill is an endorser's refusal of the honest checkpoint their deployment replays.
const ENDORSER_KILLS = ["replay_sealed_start_dropped"];

// The JS judgment of the last step: "accepted", or the message of the contract's refusal. Any other error, such as a
// unit that is not compiled, propagates.
async function judgment(unit: string, c: Judged): Promise<string> {
  try {
    const { deployment, last } = await c.poise(unit);
    deployment.js(last);
    return "accepted";
  } catch (error) {
    if (error instanceof Error && error.name === "CompactError") return error.message;
    throw error;
  }
}
const asExpected = (c: Judged, outcome: string) => (c.expected === "accepted" ? outcome === "accepted" : c.expected.test(outcome));

describe("the replay refuses every backwards or restarted sequence, in JS and in its compiled constraints", () => {
  it.each(Object.entries(CASES))("%s", async (_label, c) => {
    const { deployment, last } = await c.poise("replay");
    if (c.expected === "accepted") {
      const checked = await deployment.zk(last);
      expect(deployment.js(last)).toEqual(checked);
    } else {
      await expect(deployment.zk(last)).rejects.toThrow(/Failed direct assertion/);
      expect(() => deployment.js(last)).toThrow(c.expected);
    }
  });
});

describe("the replay discrimination mutants are killed, with the compiled unit as the control in the same test", () => {
  it("names a kill for exactly the replay mutants in mutants.json", () => {
    const mutants: { id: string; file: string; unit?: string }[] = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../circuits/conduct/mutants.json"), "utf8"));
    expect(mutants.filter(m => m.unit === "replay").map(m => m.id).sort()).toEqual([...REPLAY_MUTANTS].sort());
    expect([...Object.values(CASES).flatMap(c => c.kills), ...ENDORSER_KILLS].sort()).toEqual([...REPLAY_MUTANTS].sort());
  });

  it.each(Object.entries(CASES).flatMap(([label, c]) => c.kills.map(id => [id, label, c] as const)))("%s: %s", async (id, _label, c) => {
    expect(asExpected(c, await judgment("replay", c)), "control").toBe(true);
    const mutant = await judgment(`mutants/${id}`, c);
    expect(c.expected === "accepted" ? mutant !== "accepted" : mutant === "accepted", `mutant ${id} survived: ${mutant}`).toBe(true);
  });

  it.each(ENDORSER_KILLS)("%s: an endorser signs the honest checkpoint the unit replays, and refuses the mutant's", async id => {
    expect(await endorsement("replay"), "control").toBe("signed");
    expect(await endorsement(`mutants/${id}`), `mutant ${id} survived`).toMatch(/deploy state is not what the pinned replay constructor deploys/);
  });

  // The ZKIR leg's own control: the refusals above at ZKIR mean something only if a dropped constraint shows there.
  it("replay_clock_unordered at ZKIR: the unit's constraints refuse an action clock that runs backwards, and the mutant's accept it", async () => {
    const c = CASES["an action clock before the last one, in the same window, at the same guard clock"]!;
    const control = await c.poise("replay");
    await expect(control.deployment.zk(control.last)).rejects.toThrow(/Failed direct assertion/);
    const mutant = await c.poise("mutants/replay_clock_unordered");
    expect((await mutant.deployment.zk(mutant.last)).nextSequence).toBe(2n);
  });
});
