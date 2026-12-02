import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import {
  bytesToHex, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointDigest, conductCheckpointRoot, conductVerifierKeysDigest, mandateAtomsCommitment, mandateCommitmentHex,
  verifyConductCheckpoint, verifyConductCheckpointChain, type ConductCheckpointLink, type ConductCheckpointV1, type ConductReplayCursor,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { endorseReplayCheckpoint, replayCursor, type ConductEndorser, type ReplayEndorsementEvidence } from "../../src/conduct-replay.js";
import { deployReplay, genesisCheckpoint, REPLAY_FIXTURE_KEYS, replayBuild, tracedPayments, type ReplayDeployment } from "./replay.js";
import { runCase, STEP_FIXTURE, stepOpeningOf, worldOf, type StepOpening } from "./steps.js";

const cumulative = STEP_FIXTURE.cases.find(c => c.name === "cumulative")!;
// Cap 9 in windows of 4 s.
const world = worldOf(cumulative);
const atomsOf = (o: StepOpening) => o.statement.atoms as Uint8Array;
const rootOf = (o: StepOpening) => o.statement.rollAfter as Uint8Array;
const pinnedKeys = conductVerifierKeysDigest(REPLAY_FIXTURE_KEYS);
const build = await replayBuild();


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

// What an endorser reads for a checkpoint replayed by `d`: the fixture mandate, `d`'s deploy transaction and current
// state, and the endorsed predecessor.
const evidence = (d: ReplayDeployment, predecessor: ConductCheckpointLink | null = null): ReplayEndorsementEvidence =>
  ({ mandate: world.mandate, ledger: d.ledgerVersion, deployTransaction: d.deployTransaction, contractState: d.contractState(), predecessor });

describe("conduct replay checkpoint chain", () => {
  it("deploys at a start cursor and pins its height and predecessor root", async () => {
    const openings = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world));
    const start: ConductReplayCursor = { traceRoot: "ab".repeat(32), nextGuardSequence: 7n, nextTraceSequence: 9n, windowIndex: 2n, spent: 3n, lastTimestamp: 8n, lastGuardClock: 9n };
    const d = await deployReplay({ atoms: atomsOf(openings[0]!), height: 4n, predecessor: "cd".repeat(32), start, targets: [rootOf(openings[0]!)] });
    const held = d.ledger();
    expect(replayCursor(held)).toEqual(start);
    expect(held.height).toBe(4n);
    expect(Buffer.from(held.predecessor as Uint8Array).toString("hex")).toBe("cd".repeat(32));
    expect(held.complete).toBe(false);
    const genesis = await deployReplay(genesisCheckpoint(atomsOf(openings[0]!), [rootOf(openings[0]!)]));
    expect(replayCursor(genesis.ledger())).toEqual(CONDUCT_GENESIS_CURSOR);
    expect(Buffer.from(genesis.ledger().predecessor as Uint8Array).toString("hex")).toBe(CONDUCT_CHAIN_GENESIS_ROOT);
  });

  it("a checkpoint at its predecessor's end continues the spend, guard sequence and trace, and the chain verifies", async () => {
    const openings = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world));
    const [o0, o1, o2] = openings as [StepOpening, StepOpening, StepOpening];
    const whole = await deployReplay(genesisCheckpoint(atomsOf(o0), openings.map(rootOf)));
    for (const o of openings) await step(whole, o);

    const first = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
    expect((await step(first, o0)).complete).toBe(true);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const second = await deployReplay({ atoms: atomsOf(o0), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(o1), rootOf(o2)] });
    expect(replayCursor(second.ledger())).toEqual(c1.end);
    await step(second, o1);
    expect((await step(second, o2)).complete).toBe(true);
    expect(replayCursor(second.ledger())).toEqual(replayCursor(whole.ledger()));
    expect(second.ledger().spent).toBe(9n);

    const c2 = checkpointOf(second, 1n, conductCheckpointRoot(c1), c1.end);
    const signers = endorsers();
    const links: ConductCheckpointLink[] = [];
    for (const [checkpoint, deployed] of [[c1, first], [c2, second]] as const) {
      const predecessor = links.at(-1) ?? null;
      links.push({ checkpoint, endorsements: await Promise.all(signers.slice(0, 2).map(e => endorseReplayCheckpoint(e, checkpoint, trust, build, evidence(deployed, predecessor)))) });
    }
    expect(verifyConductCheckpointChain(links, trust)).toBe(true);
    // The atoms the compiled step circuits accepted are the library's commitment of the mandate the checkpoints name.
    for (const o of openings) expect(Buffer.from(atomsOf(o)).toString("hex")).toBe(bytesToHex(mandateAtomsCommitment(world.mandate)));
  });

  it("refuses a restarted guard's sequence-0 approval as the next checkpoint's first event, in JS and in the constraints", async () => {
    const [a, b] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]));
    await step(first, a);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const next = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(b)] });
    await expect(next.zk(b)).rejects.toThrow(/Failed direct assertion/);
    expect(() => next.js(b)).toThrow(/noncontiguous guard sequence/);
    expect(next.ledger().spent).toBe(5n);
    expect(next.ledger().complete).toBe(false);
  });

  it("refuses an over-cap approval recorded at the next guard sequence, at the honest and at a zero prior spend", async () => {
    const [a, b] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 1n, at: 3n, amount: 5n, priorSpent: 5n }]) as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]));
    await step(first, a);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const next = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(b)] });
    await expect(next.zk(b)).rejects.toThrow(/Failed direct assertion/);
    expect(() => next.js(b)).toThrow(/recorded decision|verdict/);
    await expect(next.zk(b, { priorSpent: 0n })).rejects.toThrow(/Failed direct assertion/);
    expect(() => next.js(b, { priorSpent: 0n })).toThrow(/prior spend/);
  });

  it("a second log's checkpoint, deployed at a cursor of the deployer's choosing, replays alone but cannot join the mandate's chain", async () => {
    const [a, b] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening, StepOpening];
    const [c] = await tracedPayments(world, [{ seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]));
    await step(first, a);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const signers = endorsers();
    const link1 = { checkpoint: c1, endorsements: await Promise.all(signers.slice(0, 2).map(e => endorseReplayCheckpoint(e, c1, trust, build, evidence(first)))) };
    // Signatures straight from every roster key, as misbehaving endorsers would give them.
    const signedByAll = (checkpoint: ConductCheckpointV1) => keys.map(({ publicKey, privateKey }) =>
      ({ publicKey, signature: sign(null, conductCheckpointDigest(checkpoint, trust), privateKey).toString("hex") }));
    for (const [label, o] of [["restarted log", b], ["second trace", c]] as const) {
      const start = { ...CONDUCT_GENESIS_CURSOR, traceRoot: Buffer.from(o.statement.prevRollHex as Uint8Array).toString() };
      const rogue = await deployReplay({ ...genesisCheckpoint(atomsOf(o), [rootOf(o)]), start });
      expect((await step(rogue, o)).spent, label).toBe(5n);
      const asNext = checkpointOf(rogue, 1n, conductCheckpointRoot(c1), start);
      await expect(endorseReplayCheckpoint(signers[2]!, asNext, trust, build, evidence(rogue, link1)), label).rejects.toThrow(/predecessor/);
      expect(verifyConductCheckpointChain([link1, { checkpoint: asNext, endorsements: signedByAll(asNext) }], trust), label).toBe(false);
    }
    expect(() => conductCheckpointRoot(checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, { ...CONDUCT_GENESIS_CURSOR, traceRoot: Buffer.from(b.statement.prevRollHex as Uint8Array).toString() })))
      .toThrow(/genesis/);
    // The second trace starts at the genesis cursor, so it can claim height 0: the first checkpoint's endorsers refuse it.
    const secondTrace = await deployReplay(genesisCheckpoint(atomsOf(c), [rootOf(c)]));
    await step(secondTrace, c);
    const fork = checkpointOf(secondTrace, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    for (const e of signers.slice(0, 2)) await expect(endorseReplayCheckpoint(e, fork, trust, build, evidence(secondTrace))).rejects.toThrow(/already endorsed another checkpoint/);
    const lone = await endorseReplayCheckpoint(signers[2]!, fork, trust, build, evidence(secondTrace));
    expect(verifyConductCheckpoint(fork, trust, [lone, ...link1.endorsements], null)).toBe(false);
    expect(verifyConductCheckpointChain([{ checkpoint: fork, endorsements: [lone] }], trust)).toBe(false);
  });

  it("refuses an event whose trace sequence is below the start cursor's", async () => {
    const openings = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world));
    const [o0, o1] = openings as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
    await step(first, o0);
    const end = replayCursor(first.ledger());
    expect(end.nextTraceSequence).toBe((o0.statement.traceSeq as bigint) + 1n);
    const ahead = await deployReplay({ atoms: atomsOf(o0), height: 1n, predecessor: "ee".repeat(32), start: { ...end, nextTraceSequence: (o1.statement.traceSeq as bigint) + 1n }, targets: [rootOf(o1)] });
    await expect(ahead.zk(o1)).rejects.toThrow(/Failed direct assertion/);
    expect(() => ahead.js(o1)).toThrow(/trace sequence must advance/);
  });
});
