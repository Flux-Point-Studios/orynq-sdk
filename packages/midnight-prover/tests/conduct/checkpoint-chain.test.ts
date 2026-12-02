import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointDigest, conductCheckpointRoot, conductVerifierKeysDigest, endorseConductCheckpoint,
  mandateCommitmentHex, verifyConductCheckpoint, verifyConductCheckpointChain, type ConductCheckpointV1, type ConductEndorser, type ConductReplayCursor,
} from "@fluxpointstudios/orynq-sdk-conduct";
import * as ledger from "@midnightntwrk/ledger-v8";
import * as L9 from "@midnightntwrk/ledger-v9";
import type { ProvingKeyMaterial } from "@midnightntwrk/zkir-v2";
import { describe, expect, it } from "vitest";
import { loadUnit } from "./harness.js";
import {
  deployReplay, genesisCheckpoint, OTHER_VERIFIER_KEY, REPLAY_FIXTURE_KEYS, replayCursor, replayLedgerView, tracedPayments, type ReplayDeployment,
} from "./replay.js";
import { replayInitialState } from "./replay-ledger9.js";
import { runCase, STEP_FIXTURE, stepOpeningOf, worldOf, type StepOpening } from "./steps.js";

const cumulative = STEP_FIXTURE.cases.find(c => c.name === "cumulative")!;
// Cap 9 in windows of 4 s.
const world = worldOf(cumulative);
const atomsOf = (o: StepOpening) => o.statement.atoms as Uint8Array;
const rootOf = (o: StepOpening) => o.statement.rollAfter as Uint8Array;
const pinnedKeys = conductVerifierKeysDigest(REPLAY_FIXTURE_KEYS);


// Steps `o` through both legs and returns the ledger it leaves.
async function step(d: ReplayDeployment, o: StepOpening) {
  const checked = await d.zk(o);
  const ran = d.js(o);
  expect(checked).toEqual(ran);
  return ran;
}

const keys = [1, 2, 3].map(seed => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
});
const trust = { publicKeys: keys.map(k => k.publicKey), threshold: 2 };
const endorsers = (): ConductEndorser[] => keys.map(({ publicKey, privateKey }) => {
  const endorsed = new Map<string, string>();
  return {
    publicKey, verifierKeysDigest: pinnedKeys,
    claim: (position, root) => {
      if (!endorsed.has(position)) endorsed.set(position, root);
      return endorsed.get(position)!;
    },
    sign: digest => new Uint8Array(sign(null, digest, privateKey)),
  };
});

// The checkpoint a deployment replayed, from its deploy cursor to the cursor its ledger now holds.
const checkpointOf = (d: ReplayDeployment, height: bigint, predecessorRoot: string, start: ConductReplayCursor): ConductCheckpointV1 => ({
  network: "undeployed", contractAddress: d.address, provider: "local", guardRunId: "conduct-chain", mandateCommitment: mandateCommitmentHex(world.mandate),
  height, predecessorRoot, start, end: replayCursor(d.ledger()), verifierKeysDigest: pinnedKeys, measurementDigest: "66".repeat(32),
});

describe("conduct replay checkpoint chain", () => {
  it("deploys at a start cursor and pins its height and predecessor root", async () => {
    const openings = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world));
    const start: ConductReplayCursor = { traceRoot: "ab".repeat(32), nextGuardSequence: 7n, nextTraceSequence: 9n, windowIndex: 2n, spent: 3n, lastTimestamp: 8n, lastGuardClock: 9n };
    const d = await deployReplay({ atoms: atomsOf(openings[0]!), height: 4n, predecessor: "cd".repeat(32), start, targets: [rootOf(openings[0]!)] }, openings[0]!);
    const held = d.ledger();
    expect(replayCursor(held)).toEqual(start);
    expect(held.height).toBe(4n);
    expect(Buffer.from(held.predecessor as Uint8Array).toString("hex")).toBe("cd".repeat(32));
    expect(held.complete).toBe(false);
    const genesis = await deployReplay(genesisCheckpoint(atomsOf(openings[0]!), [rootOf(openings[0]!)]), openings[0]!);
    expect(replayCursor(genesis.ledger())).toEqual(CONDUCT_GENESIS_CURSOR);
    expect(Buffer.from(genesis.ledger().predecessor as Uint8Array).toString("hex")).toBe(CONDUCT_CHAIN_GENESIS_ROOT);
  });

  it("a checkpoint at its predecessor's end continues the spend, guard sequence and trace, and the chain verifies", async () => {
    const openings = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world));
    const [o0, o1, o2] = openings as [StepOpening, StepOpening, StepOpening];
    const whole = await deployReplay(genesisCheckpoint(atomsOf(o0), openings.map(rootOf)), o0);
    for (const o of openings) await step(whole, o);

    const first = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]), o0);
    expect((await step(first, o0)).complete).toBe(true);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const second = await deployReplay({ atoms: atomsOf(o0), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(o1), rootOf(o2)] }, o1);
    expect(replayCursor(second.ledger())).toEqual(c1.end);
    await step(second, o1);
    expect((await step(second, o2)).complete).toBe(true);
    expect(replayCursor(second.ledger())).toEqual(replayCursor(whole.ledger()));
    expect(second.ledger().spent).toBe(9n);

    const c2 = checkpointOf(second, 1n, conductCheckpointRoot(c1), c1.end);
    const signers = endorsers();
    const links = [];
    for (const [checkpoint, predecessor, deployed] of [[c1, null, first], [c2, c1, second]] as const) {
      links.push({ checkpoint, endorsements: await Promise.all(signers.slice(0, 2).map(e => endorseConductCheckpoint(e, checkpoint, trust, predecessor, deployed.view()))) });
    }
    expect(verifyConductCheckpointChain(links, trust)).toBe(true);
  });

  it("refuses a restarted guard's sequence-0 approval as the next checkpoint's first event, in JS and in the constraints", async () => {
    const [a, b] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]), a);
    await step(first, a);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const next = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(b)] }, b);
    await expect(next.zk(b)).rejects.toThrow(/Failed direct assertion/);
    expect(() => next.js(b)).toThrow(/noncontiguous guard sequence/);
    expect(next.ledger().spent).toBe(5n);
    expect(next.ledger().complete).toBe(false);
  });

  it("refuses an over-cap approval recorded at the next guard sequence, at the honest and at a zero prior spend", async () => {
    const [a, b] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 1n, at: 3n, amount: 5n, priorSpent: 5n }]) as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]), a);
    await step(first, a);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const next = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(b)] }, b);
    await expect(next.zk(b)).rejects.toThrow(/Failed direct assertion/);
    expect(() => next.js(b)).toThrow(/recorded decision|verdict/);
    await expect(next.zk(b, { priorSpent: 0n })).rejects.toThrow(/Failed direct assertion/);
    expect(() => next.js(b, { priorSpent: 0n })).toThrow(/prior spend/);
  });

  it("a second log's checkpoint, deployed at a cursor of the deployer's choosing, replays alone but cannot join the mandate's chain", async () => {
    const [a, b] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening, StepOpening];
    const [c] = await tracedPayments(world, [{ seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]), a);
    await step(first, a);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const signers = endorsers();
    const link1 = { checkpoint: c1, endorsements: await Promise.all(signers.slice(0, 2).map(e => endorseConductCheckpoint(e, c1, trust, null, first.view()))) };
    // Signatures straight from every roster key, as misbehaving endorsers would give them.
    const signedByAll = (checkpoint: ConductCheckpointV1) => keys.map(({ publicKey, privateKey }) =>
      ({ publicKey, signature: sign(null, conductCheckpointDigest(checkpoint, trust), privateKey).toString("hex") }));
    for (const [label, o] of [["restarted log", b], ["second trace", c]] as const) {
      const start = { ...CONDUCT_GENESIS_CURSOR, traceRoot: Buffer.from(o.statement.prevRollHex as Uint8Array).toString() };
      const rogue = await deployReplay({ ...genesisCheckpoint(atomsOf(o), [rootOf(o)]), start }, o);
      expect((await step(rogue, o)).spent, label).toBe(5n);
      const asNext = checkpointOf(rogue, 1n, conductCheckpointRoot(c1), start);
      await expect(endorseConductCheckpoint(signers[2]!, asNext, trust, c1, rogue.view()), label).rejects.toThrow(/predecessor/);
      expect(verifyConductCheckpointChain([link1, { checkpoint: asNext, endorsements: signedByAll(asNext) }], trust), label).toBe(false);
    }
    expect(() => conductCheckpointRoot(checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, { ...CONDUCT_GENESIS_CURSOR, traceRoot: Buffer.from(b.statement.prevRollHex as Uint8Array).toString() })))
      .toThrow(/genesis/);
    // The second trace starts at the genesis cursor, so it can claim height 0: the first checkpoint's endorsers refuse it.
    const secondTrace = await deployReplay(genesisCheckpoint(atomsOf(c), [rootOf(c)]), c);
    await step(secondTrace, c);
    const fork = checkpointOf(secondTrace, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    for (const e of signers.slice(0, 2)) await expect(endorseConductCheckpoint(e, fork, trust, null, secondTrace.view())).rejects.toThrow(/already endorsed another checkpoint/);
    const lone = await endorseConductCheckpoint(signers[2]!, fork, trust, null, secondTrace.view());
    expect(verifyConductCheckpoint(fork, trust, [lone, ...link1.endorsements], null)).toBe(false);
    expect(verifyConductCheckpointChain([{ checkpoint: fork, endorsements: [lone] }], trust)).toBe(false);
  });

  it("refuses an event whose trace sequence is below the start cursor's", async () => {
    const openings = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world));
    const [o0, o1] = openings as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]), o0);
    await step(first, o0);
    const end = replayCursor(first.ledger());
    expect(end.nextTraceSequence).toBe((o0.statement.traceSeq as bigint) + 1n);
    const ahead = await deployReplay({ atoms: atomsOf(o0), height: 1n, predecessor: "ee".repeat(32), start: { ...end, nextTraceSequence: (o1.statement.traceSeq as bigint) + 1n }, targets: [rootOf(o1)] }, o1);
    await expect(ahead.zk(o1)).rejects.toThrow(/Failed direct assertion/);
    expect(() => ahead.js(o1)).toThrow(/trace sequence must advance/);
  });
});

describe("an endorser signs only what the deployment's sealed start and current ledger hold", () => {
  it("reads the sealed start, height and predecessor root, the replay's end, the verifier keys and the committee of a deployment, on Ledger 8 and Ledger 9", async () => {
    const [o] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const start: ConductReplayCursor = { ...CONDUCT_GENESIS_CURSOR, spent: 3n, nextGuardSequence: 7n };
    const checkpoint = { atoms: atomsOf(o), height: 4n, predecessor: "cd".repeat(32), start, targets: [rootOf(o)] };
    const d = await deployReplay(checkpoint, o);
    const view = d.view();
    expect(view).toEqual({ contractAddress: d.address, height: 4n, predecessorRoot: "cd".repeat(32), start, current: start, complete: false,
      verifierKeys: REPLAY_FIXTURE_KEYS, maintenanceCommittee: [] });
    const module = await loadUnit("replay");
    const keyed = new Map(Object.entries(REPLAY_FIXTURE_KEYS).map(([name, verifierKey]) => [name, { verifierKey, proverKey: new Uint8Array(0), ir: new Uint8Array(0) } as ProvingKeyMaterial]));
    const l9 = replayInitialState({ module, keys: keyed }, checkpoint, o);
    const address = String(new L9.ContractDeploy(l9).address);
    expect(replayLedgerView(module, l9, address)).toEqual({ ...view, contractAddress: address });
    const member = L9.signatureVerifyingKey(L9.sampleSigningKey());
    l9.maintenanceAuthority = new L9.ContractMaintenanceAuthority([member], 1);
    expect(replayLedgerView(module, l9, address).maintenanceCommittee).toEqual([member.value]);
  });

  it("refuses a height 1 checkpoint deployed with its spend restarted at zero, though the replay ends where the honest one would (RT-256)", async () => {
    const [a, b] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 1n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]), a);
    await step(first, a);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const signers = endorsers();
    for (const e of signers.slice(0, 2)) await endorseConductCheckpoint(e, c1, trust, null, first.view());
    // The contract replays the second 5 against the deployer's spend of 0, so window 0 would hold 10 against a cap of 9.
    const rogue = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(c1), start: { ...c1.end, spent: 0n }, targets: [rootOf(b)] }, b);
    expect((await step(rogue, b)).spent).toBe(5n);
    const claimed = checkpointOf(rogue, 1n, conductCheckpointRoot(c1), c1.end);
    expect(claimed.end).toEqual(rogue.view().current);
    for (const e of signers) await expect(endorseConductCheckpoint(e, claimed, trust, c1, rogue.view())).rejects.toThrow(/deployed at another height, predecessor or start cursor/);
    // The honest deployment at the predecessor's end refuses the same approval, so it never completes.
    const honest = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(b)] }, b);
    expect(() => honest.js(b)).toThrow(/prior spend/);
    await expect(endorseConductCheckpoint(signers[0]!, checkpointOf(honest, 1n, conductCheckpointRoot(c1), c1.end), trust, c1, honest.view()))
      .rejects.toThrow(/completed replay/);
  });

  it("refuses a genesis checkpoint deployed past a hidden approval, and so leaves the genesis slot to the honest one (RT-256)", async () => {
    const [a, b] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening, StepOpening];
    const hidden = { ...CONDUCT_GENESIS_CURSOR, traceRoot: Buffer.from(b.statement.prevRollHex as Uint8Array).toString() };
    const rogue = await deployReplay({ ...genesisCheckpoint(atomsOf(b), [rootOf(b)]), start: hidden }, b);
    expect((await step(rogue, b)).spent).toBe(5n);
    const claimed = checkpointOf(rogue, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const signers = endorsers();
    for (const e of signers) await expect(endorseConductCheckpoint(e, claimed, trust, null, rogue.view())).rejects.toThrow(/deployed at another height, predecessor or start cursor/);
    const honest = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]), a);
    await step(honest, a);
    const h = checkpointOf(honest, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const endorsements = await Promise.all(signers.slice(0, 2).map(e => endorseConductCheckpoint(e, h, trust, null, honest.view())));
    expect(verifyConductCheckpointChain([{ checkpoint: h, endorsements }], trust)).toBe(true);
  });

  it("refuses a deployment whose maintenance committee could swap its verifier keys, or whose keys are not the pinned ones", async () => {
    const [o] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const committee = [ledger.signatureVerifyingKey(ledger.sampleSigningKey())];
    const cases: [string, Parameters<typeof deployReplay>[3], RegExp | undefined][] = [
      ["control", {}, undefined],
      ["a maintenance committee", { committee }, /maintenance committee/],
      ["another key for st_pa", { verifierKeys: { ...REPLAY_FIXTURE_KEYS, st_pa: OTHER_VERIFIER_KEY } }, /verifier keys/],
      ["an extra operation", { verifierKeys: { ...REPLAY_FIXTURE_KEYS, st_extra: OTHER_VERIFIER_KEY } }, /verifier keys/],
    ];
    for (const [label, options, refusal] of cases) {
      const d = await deployReplay(genesisCheckpoint(atomsOf(o), [rootOf(o)]), o, "replay", options);
      await step(d, o);
      const signing = endorseConductCheckpoint(endorsers()[0]!, checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), trust, null, d.view());
      if (refusal === undefined) await expect(signing, label).resolves.toMatchObject({ publicKey: keys[0]!.publicKey });
      else await expect(signing, label).rejects.toThrow(refusal);
    }
  });
});
