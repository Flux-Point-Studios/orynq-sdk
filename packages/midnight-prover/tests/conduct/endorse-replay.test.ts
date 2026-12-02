import { sign } from "node:crypto";
import {
  authorizeConductCheckpoint, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointDigest, conductCheckpointRoot, mandateCommitmentHex, verifyConductCheckpoint,
  verifyConductCheckpointChain, type ConductCheckpointLink, type ConductCheckpointV1, type ConductReplayCursor, type ConductTrustSchedule,
  type MandateV1,
} from "@fluxpointstudios/orynq-sdk-conduct";
import * as L8 from "@midnightntwrk/ledger-v8";
import * as L9 from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";
import { endorseReplayCheckpoint, replayCursor, replayDeployState, type ReplayLedger } from "../../src/conduct-replay.js";
import { endorse, endorsersFor, type FixtureKey, keyOf, OPERATOR, operatorSignature, PINNED_KEYS, readOf, ROSTER, SCHEDULE, signerOf, TRUST, type ReplayRead } from "./endorsing.js";
import { loadUnit } from "./harness.js";
import {
  deployReplay, deployState, genesisCheckpoint, OTHER_VERIFIER_KEY, REPLAY_FIXTURE_KEYS, replayBuild, tracedPayments, withFieldsOf, type ReplayDeployment,
} from "./replay.js";
import { rederivedStep, runCase, STEP_FIXTURE, stepOpeningOf, worldOf, type StepOpening } from "./steps.js";

const cumulative = STEP_FIXTURE.cases.find(c => c.name === "cumulative")!;
// Cap 9 in windows of 4 s.
const world = worldOf(cumulative);
const atomsOf = (o: StepOpening) => o.statement.atoms as Uint8Array;
const rootOf = (o: StepOpening) => o.statement.rollAfter as Uint8Array;
const build = await replayBuild();
const module = await loadUnit("replay");
const pinnedKeys = PINNED_KEYS;
const LEDGERS = { 8: L8 as unknown as typeof L9, 9: L9 } as const;
const VERSIONS = [8, 9] as const;

const keys = ROSTER;
const trust = TRUST;
const endorsers = () => endorsersFor(world.mandate);

const checkpointOf = (d: ReplayDeployment, height: bigint, predecessorRoot: string, start: ConductReplayCursor): ConductCheckpointV1 => ({
  network: "undeployed", contractAddress: d.address, provider: "local", guardRunId: "endorse-replay", mandateCommitment: mandateCommitmentHex(world.mandate),
  height, predecessorRoot, start, end: replayCursor(d.ledger()), verifierKeysDigest: pinnedKeys, measurementDigest: "66".repeat(32),
});
const evidence = (d: ReplayDeployment, predecessor: ConductCheckpointLink | null = null, contractState = d.contractState()) =>
  readOf(world.mandate, d, predecessor, contractState);
const quorumOf = async (checkpoint: ConductCheckpointV1, d: ReplayDeployment, predecessor: ConductCheckpointLink | null = null): Promise<ConductCheckpointLink> =>
  ({ checkpoint, endorsements: await Promise.all(endorsers().slice(0, 2).map(e => endorse(build, e, checkpoint, evidence(d, predecessor)))) });

// Every roster endorser refuses `checkpoint` with `refusal`, each before claiming its position.
async function refusedByAll(checkpoint: ConductCheckpointV1, ev: ReplayRead, refusal: RegExp, label = "") {
  for (const e of endorsers()) {
    await expect(endorse(build, e, checkpoint, ev), label).rejects.toThrow(refusal);
    expect(e.claims, label).toBe(0);
  }
}
const NOT_PINNED = /deploy state is not what the pinned replay constructor deploys/;

// Payment a approves 5 at 2 s and payment b another 5 at 3 s, in one window of the cap-9 mandate.
const overCap = async () => await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 1n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening, StepOpening];
// The state a genesis deployment of `a` holds once it replayed `a`.
async function afterReplaying(a: StepOpening, version: ReplayLedger) {
  const d = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]), "replay", version);
  d.js(a);
  return LEDGERS[version].ContractState.deserialize(d.contractState());
}

describe("an endorser signs a replay checkpoint only when the deployment's initial state is the pinned constructor's", () => {
  it.each(VERSIONS)("signs the honest chain on Ledger %s, and the chain verifies", async version => {
    const openings = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world));
    const [o0, o1, o2] = openings as [StepOpening, StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]), "replay", version);
    first.js(o0);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const link1 = await quorumOf(c1, first);
    const second = await deployReplay({ atoms: atomsOf(o0), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(o1), rootOf(o2)] }, "replay", version);
    second.js(o1);
    second.js(o2);
    const c2 = checkpointOf(second, 1n, conductCheckpointRoot(c1), c1.end);
    const link2 = await quorumOf(c2, second, link1);
    expect(verifyConductCheckpointChain([link1, link2], SCHEDULE)).toBe(true);
    expect(c2.end.spent).toBe(9n);
  });

  it.each(VERSIONS.flatMap(version => [[version, 1], [version, 0]] as const))(
    "refuses variant A on Ledger %s (maintenance threshold %s): a deploy state already complete past payment a with its 5 dropped", async (version, threshold) => {
      const [a, b] = await overCap();
      const genesis = genesisCheckpoint(atomsOf(a), [rootOf(a)]);
      const lib = LEDGERS[version];
      const forged = withFieldsOf(module, await afterReplaying(a, version), replayDeployState(version, build, genesis) as L9.ContractState, ["spent"]);
      forged.maintenanceAuthority = new lib.ContractMaintenanceAuthority([], threshold, 0n);
      const rogue = await deployState(forged);
      expect(rogue.ledger().complete).toBe(true);
      expect(replayCursor(rogue.ledger()).spent).toBe(0n);
      const c0 = checkpointOf(rogue, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
      await refusedByAll(c0, evidence(rogue), NOT_PINNED);
      // An honest deploy of another contract does not stand in for the rogue's.
      const honest = await deployReplay(genesis, "replay", version);
      await refusedByAll(c0, { ...evidence(rogue), deployTransaction: honest.deployTransaction }, /does not deploy the checkpoint's contract/);
      // The honest height-1 replay of b at c0's end would then complete: 10 in window 0 under a cap of 9.
      const next = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(c0), start: c0.end, targets: [rootOf(b)] }, "replay", version);
      expect(next.js(b).complete).toBe(true);
    });

  it.each(VERSIONS)("refuses variant B on Ledger %s: a genesis start sealed with working fields already past payment a, then a real step for b", async version => {
    const [a, b] = await overCap();
    const pinned = replayDeployState(version, build, genesisCheckpoint(atomsOf(a), [rootOf(b)])) as L9.ContractState;
    const forged = withFieldsOf(module, pinned, await afterReplaying(a, version), ["nextSequence", "latestRoot", "nextTraceSequence", "lastTimestamp", "lastGuardClock"]);
    const rogue = await deployState(forged);
    if (version === 8) await expect(rogue.zk(b)).resolves.toMatchObject({ complete: true, spent: 5n });
    expect(rogue.js(b)).toMatchObject({ complete: true, spent: 5n });
    await refusedByAll(checkpointOf(rogue, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), evidence(rogue), NOT_PINNED);
  });

  it.each(VERSIONS)("refuses on Ledger %s a deploy state that differs from the pinned constructor's in any one field", async version => {
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const genesis = genesisCheckpoint(atomsOf(o0), [rootOf(o0)]);
    const lib = LEDGERS[version];
    const pinned = () => replayDeployState(version, build, genesis) as L9.ContractState;
    const after = await afterReplaying(o0, version);
    const withAuthority = (committee: readonly string[], threshold: number, counter: bigint) => {
      const state = pinned();
      state.maintenanceAuthority = new lib.ContractMaintenanceAuthority([...committee] as never, threshold, counter);
      return state;
    };
    const withOperation = (name: string, key: Uint8Array) => {
      const state = pinned();
      const operation = new lib.ContractOperation();
      operation.verifierKey = key;
      state.setOperation(name, operation);
      return state;
    };
    const member = lib.signatureVerifyingKey(lib.sampleSigningKey());
    const forgeries: Record<string, L9.ContractState> = {
      "replayed": withFieldsOf(module, pinned(), after, ["replayed"]),
      "complete": withFieldsOf(module, pinned(), after, ["complete"]),
      "spent": withFieldsOf(module, pinned(), after, ["spent"]),
      "the trace root": withFieldsOf(module, pinned(), after, ["latestRoot"]),
      "the authority's counter": withAuthority([], 1, 1n),
      "the authority's threshold (0)": withAuthority([], 0, 0n),
      "the authority's threshold (2)": withAuthority([], 2, 0n),
      "a committee member": withAuthority([member as never], 1, 0n),
      "an extra operation": withOperation("st_extra", REPLAY_FIXTURE_KEYS.st_pa!),
      "another key for st_pa": withOperation("st_pa", OTHER_VERIFIER_KEY),
      "a missing operation": replayDeployState(version, { ...build, verifierKeys: { st_ea: REPLAY_FIXTURE_KEYS.st_ea!, st_pa: REPLAY_FIXTURE_KEYS.st_pa! } }, genesis) as L9.ContractState,
    };
    for (const [label, forged] of Object.entries(forgeries)) {
      const rogue = await deployState(forged);
      // The current state is the honest replay's, so only the deploy state differs.
      const honest = await deployReplay(genesis, "replay", version);
      honest.js(o0);
      const checkpoint = { ...checkpointOf(honest, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), contractAddress: rogue.address };
      await refusedByAll(checkpoint, { ...evidence(rogue), contractState: honest.contractState() }, NOT_PINNED, label);
    }
  });

  it.each(VERSIONS)("refuses on Ledger %s a deployment whose maintenance authority swapped a key: threshold 0 unsigned, and swap, restore and drop", async version => {
    const lib = LEDGERS[version];
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const genesis = genesisCheckpoint(atomsOf(o0), [rootOf(o0)]);
    const now = new Date();
    const seconds = BigInt(Math.floor(now.getTime() / 1000));
    const block = { secondsSinceEpoch: seconds, secondsSinceEpochErr: 0, parentBlockHash: "0".repeat(64), lastBlockTime: seconds - 1n };
    const strict = new lib.WellFormedStrictness();
    strict.enforceBalancing = false;
    const ttl = new Date(now.getTime() + 600_000);
    const noProofs = { check: async () => { throw new Error("no circuit"); }, prove: async () => { throw new Error("no circuit"); }, lookupKey: async () => undefined };
    let chain = lib.LedgerState.blank("undeployed");
    const apply = (tx: L9.FinalizedTransaction) => {
      const [next, result] = chain.apply(tx.wellFormed(chain, strict, now), new lib.TransactionContext(chain, block));
      chain = next;
      return result.type;
    };
    const update = async (address: string, updates: L9.SingleUpdate[], counter: bigint, signer?: L9.SigningKey) => {
      let maintenance = new lib.MaintenanceUpdate(address, updates, counter);
      if (signer !== undefined) maintenance = maintenance.addSignature(0n, lib.signData(signer, maintenance.dataToSign));
      return apply((await lib.Transaction.fromParts("undeployed", undefined, undefined, lib.Intent.new(ttl).addMaintenanceUpdate(maintenance)).prove(noProofs as never, lib.CostModel.initialCostModel())).bind());
    };
    const swap = (key: Uint8Array) => [new lib.VerifierKeyRemove("st_pa", new lib.ContractOperationVersion("v3")),
      new lib.VerifierKeyInsert("st_pa", new lib.ContractOperationVersionedVerifierKey("v3", key))];
    const deployed = async (authority: L9.ContractMaintenanceAuthority) => {
      const state = replayDeployState(version, build, genesis) as L9.ContractState;
      state.maintenanceAuthority = authority;
      const d = await deployState(state);
      expect(apply(lib.Transaction.deserialize("signature", "proof", "binding", d.deployTransaction))).toBe("success");
      return d;
    };
    // Threshold 0: anyone swaps a key without a signature.
    const open = await deployed(new lib.ContractMaintenanceAuthority([], 0, 0n));
    expect(await update(open.address, swap(OTHER_VERIFIER_KEY), 0n)).toBe("success");
    // A one-key committee swaps st_pa, restores it and drops to no committee: only the counter shows the history.
    const sk = lib.sampleSigningKey();
    const held = await deployed(new lib.ContractMaintenanceAuthority([lib.signatureVerifyingKey(sk)], 1, 0n));
    expect(await update(held.address, swap(OTHER_VERIFIER_KEY), 0n, sk)).toBe("success");
    expect(await update(held.address, [...swap(REPLAY_FIXTURE_KEYS.st_pa!), new lib.ReplaceAuthority(new lib.ContractMaintenanceAuthority([], 1, 2n))], 1n, sk)).toBe("success");
    const restored = chain.index(held.address)!;
    expect([restored.maintenanceAuthority.committee.length, restored.maintenanceAuthority.threshold, restored.maintenanceAuthority.counter]).toEqual([0, 1, 2n]);
    expect(Buffer.from(restored.operation("st_pa")!.verifierKey).equals(Buffer.from(REPLAY_FIXTURE_KEYS.st_pa!))).toBe(true);
    for (const d of [open, held]) {
      const checkpoint = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
      await refusedByAll(checkpoint, evidence(d, null, chain.index(d.address)!.serialize()), NOT_PINNED);
    }
    // The pinned deploy state can sign nothing: an unsigned update fails.
    const pinned = await deployed(new lib.ContractMaintenanceAuthority([], 1, 0n));
    await expect(update(pinned.address, swap(OTHER_VERIFIER_KEY), 0n)).rejects.toThrow(/does not meet required threshold/);
  });

  it.each(VERSIONS)("refuses on Ledger %s a current state that is incomplete, at another end, or past a maintenance update", async version => {
    const lib = LEDGERS[version];
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const d = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]), "replay", version);
    const incomplete = d.contractState();
    d.js(o0);
    const c0 = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const withAuthority = (threshold: number, counter: bigint) => {
      const state = lib.ContractState.deserialize(d.contractState());
      state.maintenanceAuthority = new lib.ContractMaintenanceAuthority([], threshold, counter);
      return state.serialize();
    };
    await refusedByAll(c0, evidence(d, null, incomplete), /completed replay at its end cursor/, "incomplete");
    await refusedByAll({ ...c0, end: { ...c0.end, spent: 3n } }, evidence(d), /completed replay at its end cursor/, "another end");
    await refusedByAll(c0, evidence(d, null, withAuthority(1, 1n)), /maintenance authority/, "counter 1");
    await refusedByAll(c0, evidence(d, null, withAuthority(0, 0n)), /maintenance authority/, "threshold 0");
    await expect(endorse(build, endorsers()[0]!, c0, evidence(d))).resolves.toMatchObject({ publicKey: keys[0]!.publicKey });
  });

  it("refuses a height 1 deployment with its spend restarted at zero, and a genesis deployment past a hidden approval (RT-256)", async () => {
    const [a, b] = await overCap();
    const first = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]));
    first.js(a);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const link1 = await quorumOf(c1, first);
    const reset = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(c1), start: { ...c1.end, spent: 0n }, targets: [rootOf(b)] });
    expect(reset.js(b).spent).toBe(5n);
    await refusedByAll(checkpointOf(reset, 1n, conductCheckpointRoot(c1), c1.end), evidence(reset, link1), NOT_PINNED, "spend reset");
    const [, restarted] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 5n, priorSpent: 0n }, { seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening, StepOpening];
    const hidden = await deployReplay({ ...genesisCheckpoint(atomsOf(restarted), [rootOf(restarted)]), start: { ...CONDUCT_GENESIS_CURSOR, traceRoot: Buffer.from(restarted.statement.prevRollHex as Uint8Array).toString() } });
    hidden.js(restarted);
    await refusedByAll(checkpointOf(hidden, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), evidence(hidden), NOT_PINNED, "hidden approval");
  });

  it("refuses a deployment for the named mandate's commitment under other atoms (a cap of 1000, a 1-second window), at height 0 and height 1", async () => {
    const real = await overCap();
    const first = await deployReplay(genesisCheckpoint(atomsOf(real[0]), [rootOf(real[0])]));
    first.js(real[0]);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const link1 = await quorumOf(c1, first);
    for (const [label, atoms] of [["a cap of 1000", { capAmount: 1000n }], ["a 1-second window", { windowSeconds: 1n }]] as const) {
      const [a, unstated] = real.map(o => rederivedStep(o, { context: { atoms: { ...o.context.atoms, ...atoms } } })) as [StepOpening, StepOpening];
      const b = rederivedStep(unstated, { context: { priorSpent: unstated.statement.windowIndex === a.statement.windowIndex ? 5n : 0n } });
      // The circuits enforce the deployer's atoms: both approvals of 5 replay.
      const genesis = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a), rootOf(b)]));
      genesis.js(a);
      expect(genesis.js(b).complete, label).toBe(true);
      await refusedByAll(checkpointOf(genesis, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), evidence(genesis), NOT_PINNED, `${label} at height 0`);
      const restated = rederivedStep(b, { context: { priorSpent: c1.end.windowIndex === b.statement.windowIndex ? c1.end.spent : 0n } });
      const second = await deployReplay({ atoms: atomsOf(restated), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(restated)] });
      expect(second.js(restated).complete, label).toBe(true);
      await refusedByAll(checkpointOf(second, 1n, conductCheckpointRoot(c1), c1.end), evidence(second, link1), NOT_PINNED, `${label} at height 1`);
    }
  });

  it("refuses, before claiming, another mandate, unpinned keys, an unendorsed predecessor and a key off the roster", async () => {
    const [o0, o1] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
    first.js(o0);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const link1 = await quorumOf(c1, first);
    const second = await deployReplay({ atoms: atomsOf(o0), height: 1n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(o1)] });
    second.js(o1);
    const c2 = checkpointOf(second, 1n, conductCheckpointRoot(c1), c1.end);
    const raised: MandateV1 = { ...world.mandate, spendCap: { ...world.mandate.spendCap, amount: 1000n } };
    await refusedByAll(c1, { ...evidence(first), mandate: raised }, /not the one the checkpoint names/);
    await refusedByAll({ ...c1, verifierKeysDigest: "77".repeat(32) }, evidence(first), /verifier keys are not the pinned ones/);
    for (const [label, predecessor] of [
      ["no predecessor", null], ["one endorsement", { ...link1, endorsements: link1.endorsements.slice(0, 1) }],
      ["a quorum over another root", { checkpoint: c1, endorsements: keys.slice(0, 2).map(({ publicKey, privateKey }) =>
        ({ publicKey, signature: sign(null, conductCheckpointDigest({ ...c1, end: { ...c1.end, spent: 1n } }, trust), privateKey).toString("hex") })) }],
    ] as const) await refusedByAll(c2, evidence(second, predecessor), /predecessor/, label);
    const outsider = { ...endorsers()[0]!, publicKey: keyOf(9).publicKey };
    await expect(endorse(build, outsider, c1, evidence(first))).rejects.toThrow(/roster/);
    const following = await quorumOf(c2, second, link1);
    expect(verifyConductCheckpoint(c2, trust, following.endorsements, c1)).toBe(true);
  });

  it("claims before it signs, signs one endorsement digest per height, and refuses a signer that returns no valid signature", async () => {
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const genesis = genesisCheckpoint(atomsOf(o0), [rootOf(o0)]);
    const first = await deployReplay(genesis);
    first.js(o0);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const [a] = endorsers();
    await endorse(build, a!, c1, evidence(first));
    // The claim holds the whole endorsement digest: the identical request is signed again, another deployment of the same
    // root is not.
    await expect(endorse(build, a!, c1, evidence(first))).resolves.toBeDefined();
    const redeployed = await deployReplay(genesis);
    redeployed.js(o0);
    const again = checkpointOf(redeployed, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    expect(conductCheckpointRoot(again)).toBe(conductCheckpointRoot(c1));
    await expect(endorse(build, a!, again, evidence(redeployed))).rejects.toThrow(/already endorsed another checkpoint/);
    // A second trace's approval, also from the genesis, at height 0.
    const [secondTrace] = await tracedPayments(world, [{ seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening];
    const fork = await deployReplay(genesisCheckpoint(atomsOf(secondTrace), [rootOf(secondTrace)]));
    fork.js(secondTrace);
    await expect(endorse(build, a!, checkpointOf(fork, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), evidence(fork))).rejects.toThrow(/already endorsed another checkpoint/);
    let signed = 0;
    const unrecorded = { ...endorsers()[1]!, claim: async () => { throw new Error("disk full"); }, sign: async () => { signed += 1; return new Uint8Array(64); } };
    await expect(endorse(build, unrecorded, c1, evidence(first))).rejects.toThrow(/disk full/);
    expect(signed).toBe(0);
    await expect(endorse(build, { ...endorsers()[1]!, sign: () => new Uint8Array(64) }, c1, evidence(first))).rejects.toThrow(/signature/);
  });

  it("refuses, before claiming, a predecessor quorum under any roster but the pinned schedule's: an attacker roster cannot burn height 2, or height 7 with no chain yet (F1, F1b)", async () => {
    const attackers = [11, 12, 13, 14].map(keyOf);
    const wide = { publicKeys: [...ROSTER, ...attackers].map(k => k.publicKey), threshold: 4 };
    const [o0, o1, o2] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening, StepOpening, StepOpening];
    // The cursor the honest replay of o0 and o1 ends at.
    const afterO1 = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0), rootOf(o1)]));
    afterO1.js(o0);
    afterO1.js(o1);
    for (const height of [2n, 7n]) {
      // A predecessor never deployed, ending where the honest replay of o1 ends, "endorsed" by the four attacker keys.
      const forged: ConductCheckpointV1 = {
        network: "undeployed", contractAddress: "forged", provider: "attacker", guardRunId: "forged", mandateCommitment: mandateCommitmentHex(world.mandate),
        height: height - 1n, predecessorRoot: "ab".repeat(32), start: { ...CONDUCT_GENESIS_CURSOR, traceRoot: "cd".repeat(32) }, end: replayCursor(afterO1.ledger()),
        verifierKeysDigest: pinnedKeys, measurementDigest: "77".repeat(32),
      };
      const link = { checkpoint: forged, endorsements: attackers.map(({ publicKey, privateKey }) => ({ publicKey, signature: sign(null, conductCheckpointDigest(forged, wide), privateKey).toString("hex") })) };
      // A genuine replay of o2 that follows it, deployed and completed.
      const rogue = await deployReplay({ atoms: atomsOf(o0), height, predecessor: conductCheckpointRoot(forged), start: forged.end, targets: [rootOf(o2)] });
      expect(rogue.js(o2).complete).toBe(true);
      const claimed = checkpointOf(rogue, height, conductCheckpointRoot(forged), forged.end);
      for (const e of endorsers()) {
        await expect(endorse(build, e, claimed, evidence(rogue, link)), `height ${height}`).rejects.toThrow(/predecessor carries no quorum/);
        expect(e.claims).toBe(0);
      }
    }
    // The honest chain still signs every height under the pinned policy.
    const signers = endorsers();
    const d0 = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
    d0.js(o0);
    const c0 = checkpointOf(d0, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const l0 = { checkpoint: c0, endorsements: await Promise.all(signers.map(e => endorse(build, e, c0, evidence(d0)))) };
    const d1 = await deployReplay({ atoms: atomsOf(o0), height: 1n, predecessor: conductCheckpointRoot(c0), start: c0.end, targets: [rootOf(o1)] });
    d1.js(o1);
    const c1 = checkpointOf(d1, 1n, conductCheckpointRoot(c0), c0.end);
    const l1 = { checkpoint: c1, endorsements: await Promise.all(signers.map(e => endorse(build, e, c1, evidence(d1, l0)))) };
    const d2 = await deployReplay({ atoms: atomsOf(o0), height: 2n, predecessor: conductCheckpointRoot(c1), start: c1.end, targets: [rootOf(o2)] });
    d2.js(o2);
    const c2 = checkpointOf(d2, 2n, conductCheckpointRoot(c1), c1.end);
    const l2 = { checkpoint: c2, endorsements: await Promise.all(signers.map(e => endorse(build, e, c2, evidence(d2, l1)))) };
    expect(verifyConductCheckpointChain([l0, l1, l2], SCHEDULE)).toBe(true);
  });

  it("refuses, before claiming, a checkpoint the mandate's operator did not sign: made-up events, another key, another body, none, or no operator pinned (F3)", async () => {
    // Guard events built by hand, with no operator key: a complete replay of a made-up payment.
    const [madeUp] = await tracedPayments(world, [{ seq: 0n, at: 2n, amount: 1n, priorSpent: 0n }]) as [StepOpening];
    const fake = await deployReplay(genesisCheckpoint(atomsOf(madeUp), [rootOf(madeUp)]));
    fake.js(madeUp);
    const c = checkpointOf(fake, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const honest = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
    honest.js(o0);
    const h = checkpointOf(honest, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    for (const [label, operatorSigned] of [
      ["another key", operatorSignature(c, keyOf(31))], ["another body", operatorSignature(h)], ["none", ""], ["malformed", "zz"],
    ] as const) await refusedByAll(c, { ...evidence(fake), operatorSignature: operatorSigned }, /operator/, label);
    const unpinned = endorsersFor(world.mandate).map(e => Object.assign(e, { operators: {} }));
    for (const e of unpinned) {
      await expect(endorse(build, e, h, evidence(honest))).rejects.toThrow(/no operator is pinned/i);
      expect(e.claims).toBe(0);
    }
  });

  it("an operator authorizes one body per height, so splitting a trace's prefixes among endorsers stalls nothing the operator signed (F3)", async () => {
    const openings = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as StepOpening[];
    const prefixes = [];
    for (const n of [1, 2, 3]) {
      const steps = openings.slice(0, n);
      const d = await deployReplay(genesisCheckpoint(atomsOf(steps[0]!), steps.map(rootOf)));
      for (const step of steps) d.js(step);
      prefixes.push({ d, c: { ...checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), guardRunId: `prefix-${n}` } });
    }
    const [p1, p2, whole] = prefixes as [typeof prefixes[0], typeof prefixes[0], typeof prefixes[0]];
    const operator = signerOf(OPERATOR);
    const signature = await authorizeConductCheckpoint(operator, whole.c);
    for (const p of [p1, p2]) await expect(authorizeConductCheckpoint(operator, p.c)).rejects.toThrow(/already authorized another checkpoint/);
    expect(await authorizeConductCheckpoint(operator, whole.c)).toBe(signature);
    // The prefixes reach endorsers only with signatures the operator did not give: each is refused before any claim.
    for (const p of [p1, p2]) await refusedByAll(p.c, { ...evidence(p.d), operatorSignature: signature }, /operator/);
    const signers = endorsers();
    const endorsements = await Promise.all(signers.map(e => endorse(build, e, whole.c, { ...evidence(whole.d), operatorSignature: signature })));
    expect(verifyConductCheckpointChain([{ checkpoint: whole.c, endorsements }], SCHEDULE)).toBe(true);
  });

  it.each(VERSIONS)("refuses on Ledger %s a checkpoint labelled with a network other than its deploy transaction's, even under the operator's signature (F2)", async version => {
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const d = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]), "replay", version);
    d.js(o0);
    const c = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    for (const network of ["preprod", "mainnet"]) await refusedByAll({ ...c, network }, evidence(d), /not for the checkpoint's network/, network);
    await expect(endorse(build, endorsers()[0]!, c, evidence(d))).resolves.toMatchObject({ publicKey: keys[0]!.publicKey });
  });

  it("refuses relabelled providers, run ids and measurements: unsigned by the operator, or after the endorser signed the honest labels (F2)", async () => {
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const d = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
    d.js(o0);
    const c = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const relabelled = { provider: "attacker-provider", guardRunId: "forged-run-id", measurementDigest: "ab".repeat(32) };
    // The honest operator's signature covers the labels.
    for (const [field, value] of Object.entries(relabelled)) {
      await refusedByAll({ ...c, [field]: value }, { ...evidence(d), operatorSignature: operatorSignature(c) }, /operator/, field);
    }
    // An endorser that signed the honest checkpoint refuses the same root under other labels, even with a valid operator
    // signature over them: its claim holds the whole endorsement digest.
    const signers = endorsers();
    for (const e of signers.slice(0, 2)) await endorse(build, e, c, evidence(d));
    for (const [field, value] of Object.entries(relabelled)) {
      const other = { ...c, [field]: value };
      expect(conductCheckpointRoot(other)).toBe(conductCheckpointRoot(c));
      for (const e of signers.slice(0, 2)) await expect(endorse(build, e, other, evidence(d)), field).rejects.toThrow(/already endorsed another checkpoint/);
    }
  });

  it("G1: a checkpoint whose end getter answers spent 0 to one read is endorsed, if at all, as the checkpoint it first read; no quorum forms over a spend never replayed", async () => {
    const [a] = await overCap();
    const d0 = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]));
    d0.js(a);
    const honest = checkpointOf(d0, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const dropped = { ...honest, end: { ...honest.end, spent: 0n } };
    for (const first of [dropped.end, honest.end]) {
      const signers = endorsers();
      const outcomes = [];
      for (const e of signers.slice(0, 2)) {
        const request = twoFaced(honest, "end", [first, first === honest.end ? dropped.end : honest.end]);
        outcomes.push(await endorseReplayCheckpoint(e, request, build, { ...evidence(d0), operatorSignature: operatorSignature(honest) }).then(sig => sig, (x: Error) => x.message));
      }
      const signed = outcomes.filter((o): o is { publicKey: string; signature: string } => typeof o !== "string");
      expect(verifyConductCheckpointChain([{ checkpoint: dropped, endorsements: signed }], SCHEDULE)).toBe(false);
      if (first === honest.end) expect(verifyConductCheckpointChain([{ checkpoint: honest, endorsements: signed }], SCHEDULE)).toBe(true);
    }
  });

  it("G2, G3: a predecessor link, an evidence mandate and an endorser pin answering one value to one read and another to the next are refused or read once", async () => {
    const [a, b] = await overCap();
    const forged = checkpointOf(await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)])), 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const pred = { ...forged, end: { ...CONDUCT_GENESIS_CURSOR, traceRoot: Buffer.from(b.statement.prevRollHex as Uint8Array).toString(), nextGuardSequence: 1n, nextTraceSequence: 1n } };
    const d1 = await deployReplay({ atoms: atomsOf(a), height: 1n, predecessor: conductCheckpointRoot(pred), start: pred.end, targets: [rootOf(b)] });
    d1.js(b);
    const c1 = checkpointOf(d1, 1n, conductCheckpointRoot(pred), pred.end);
    // G2: each endorser's schedule has a threshold that answers 2, then 0.
    for (const e of ROSTER.map(key => endorsersFor(world.mandate, [{ trust: twoFaced(TRUST, "threshold", [2, 0]), anchors: {}, closed: [] }], [key])[0]!)) {
      await expect(endorse(build, e, c1, evidence(d1, { checkpoint: pred, endorsements: [] }))).rejects.toThrow(/predecessor carries no quorum/);
      expect(e.claims).toBe(0);
    }
    // G3: the mandate's cap answers 9, then 1000; the deployment holds atoms for a cap of 1000.
    const real = await overCap();
    const [ra, unstated] = real.map(o => rederivedStep(o, { context: { atoms: { ...o.context.atoms, capAmount: 1000n } } })) as [StepOpening, StepOpening];
    const rb = rederivedStep(unstated, { context: { priorSpent: 5n } });
    const d = await deployReplay(genesisCheckpoint(atomsOf(ra), [rootOf(ra), rootOf(rb)]));
    d.js(ra);
    d.js(rb);
    const c = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    for (const e of endorsers()) {
      const mandate = twoFaced(world.mandate, "spendCap", [world.mandate.spendCap, { ...world.mandate.spendCap, amount: 1000n }]);
      await expect(endorse(build, e, c, { ...evidence(d), mandate })).rejects.toThrow(NOT_PINNED);
      expect(e.claims).toBe(0);
    }
  });

  it("reads every property of every argument at most once: endorseReplayCheckpoint and replayDeployState", async () => {
    const [o0, o1] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening, StepOpening];
    const first = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
    first.js(o0);
    const c0 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const link0 = await quorumOf(c0, first);
    const second = await deployReplay({ atoms: atomsOf(o0), height: 1n, predecessor: conductCheckpointRoot(c0), start: c0.end, targets: [rootOf(o1)] });
    second.js(o1);
    const c1 = checkpointOf(second, 1n, conductCheckpointRoot(c0), c0.end);
    const [e] = endorsers();
    expect(await rereads(w => endorseReplayCheckpoint(w(e!), w(c1), w(build), w({ ...evidence(second, link0), operatorSignature: operatorSignature(c1) })))).toEqual([]);
    expect(await rereads(w => replayDeployState(8, w(build), w(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]))))).toEqual([]);
  });

  describe("a roster rotation: the endorser signs under the current epoch only, continuing a mandate only from its anchor or a current quorum", () => {
    const NEW = [4, 5, 6].map(keyOf);
    const R1 = { publicKeys: NEW.map(k => k.publicKey), threshold: 2 };
    const rotation = (anchors: ConductTrustSchedule[number]["anchors"], closed: readonly string[] = []): ConductTrustSchedule =>
      [{ trust: TRUST, anchors: {}, closed: [] }, { trust: R1, anchors, closed }];
    const anchorAt = (c: ConductCheckpointV1) => ({ [c.mandateCommitment]: { height: c.height, root: conductCheckpointRoot(c) } });
    const retiredSign = (i: number, c: ConductCheckpointV1) => ({ publicKey: ROSTER[i]!.publicKey, signature: sign(null, conductCheckpointDigest(c, TRUST), ROSTER[i]!.privateKey).toString("hex") });
    // The genesis of `a` endorsed by the outgoing roster, under the one-epoch schedule before the rotation.
    async function genesisOf(a: StepOpening) {
      const d = await deployReplay(genesisCheckpoint(atomsOf(a), [rootOf(a)]));
      d.js(a);
      const c = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
      return { d, c, link: { checkpoint: c, endorsements: await Promise.all(endorsers().slice(0, 2).map(e => endorse(build, e, c, evidence(d)))) } };
    }
    async function successorOf(predecessor: ConductCheckpointV1, atoms: StepOpening, step: StepOpening) {
      const d = await deployReplay({ atoms: atomsOf(atoms), height: predecessor.height + 1n, predecessor: conductCheckpointRoot(predecessor), start: predecessor.end, targets: [rootOf(step)] });
      expect(d.js(step).complete).toBe(true);
      return { d, c: checkpointOf(d, predecessor.height + 1n, conductCheckpointRoot(predecessor), predecessor.end) };
    }

    it("E1: retired keys' spend-reset predecessor is refused by the new roster before any claim, whether the rotation anchored the mandate or closed it", async () => {
      const [a, b] = await overCap();
      const zero = await genesisOf(a);
      expect(zero.c.end.spent).toBe(5n);
      const forged: ConductCheckpointV1 = { ...zero.c, height: 1n, predecessorRoot: conductCheckpointRoot(zero.c), start: zero.c.end, end: { ...zero.c.end, spent: 0n }, contractAddress: "ab".repeat(32) };
      const forgedLink = { checkpoint: forged, endorsements: [retiredSign(0, forged), retiredSign(1, forged)] };
      const two = await successorOf(forged, a, b);
      for (const schedule of [rotation(anchorAt(zero.c)), rotation({})]) {
        const current = endorsersFor(world.mandate, schedule, NEW);
        for (const e of current) {
          await expect(endorse(build, e, two.c, evidence(two.d, forgedLink))).rejects.toThrow(/predecessor carries no quorum under the current trust epoch/);
          expect(e.claims).toBe(0);
        }
        expect(verifyConductCheckpointChain([zero.link, forgedLink], schedule)).toBe(false);
      }
    });

    it("E2: a mandate new since the rotation is endorsed and verifies under the new roster alone", async () => {
      const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
      const d = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
      d.js(o0);
      const c = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
      const schedule = rotation({});
      const current = endorsersFor(world.mandate, schedule, NEW);
      const link = { checkpoint: c, endorsements: await Promise.all(current.slice(0, 2).map(e => endorse(build, e, c, evidence(d)))) };
      expect(verifyConductCheckpointChain([link], schedule)).toBe(true);
    });

    it("refuses, before any claim, a restarted genesis of a mandate the rotation closed; an unrelated mandate stays live", async () => {
      const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
      const d = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
      d.js(o0);
      const c = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
      const closing = rotation({}, [c.mandateCommitment]);
      for (const e of endorsersFor(world.mandate, closing, NEW)) {
        await expect(endorse(build, e, c, evidence(d))).rejects.toThrow(/was closed at a trust rotation/);
        expect(e.claims).toBe(0);
      }
      const unrelated = endorsersFor(world.mandate, rotation({}, ["ab".repeat(32)]), NEW);
      const link = { checkpoint: c, endorsements: await Promise.all(unrelated.slice(0, 2).map(e => endorse(build, e, c, evidence(d)))) };
      expect(verifyConductCheckpointChain([link], closing)).toBe(false);
      expect(verifyConductCheckpointChain([link], rotation({}, ["ab".repeat(32)]))).toBe(true);
    });

    // Keys kept across a rotation keep their claim stores: [A, B, C, D] 3-of-4 or [A, B, C] 2-of-3, rotated to [A, B, E] 2-of-3.
    const [A, B, C, D, E] = [31, 32, 33, 34, 35].map(keyOf) as [FixtureKey, FixtureKey, FixtureKey, FixtureKey, FixtureKey];
    const KEPT = { publicKeys: [A, B, E].map(k => k.publicKey), threshold: 2 };
    async function twoHeights() {
      const [o0, o1] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening, StepOpening];
      const d0 = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]));
      d0.js(o0);
      const c0 = checkpointOf(d0, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
      return { d0, c0, ...(await successorOf(c0, o0, o1)) };
    }
    const repinned = (outgoing: ConductTrustSchedule, c0: ConductCheckpointV1): ConductTrustSchedule => [...outgoing, { trust: KEPT, anchors: anchorAt(c0), closed: [] }];

    for (const [label, outgoing, keys] of [
      ["F1 (a): two kept keys of a 3-of-4 roster whose other keys were lost", { publicKeys: [A, B, C, D].map(k => k.publicKey), threshold: 3 }, [A, B, C]],
      ["F1 (b): no key lost, a 2-of-3 roster rotates one key", { publicKeys: [A, B, C].map(k => k.publicKey), threshold: 2 }, [A, B]],
    ] as const) {
      it(`${label}: kept keys that endorsed height 1 under the outgoing policy re-sign the identical body under the new one, and the chain continues`, async () => {
        const { d0, c0, d: d1, c: c1 } = await twoHeights();
        const old: ConductTrustSchedule = [{ trust: outgoing, anchors: {}, closed: [] }];
        const signers = endorsersFor(world.mandate, old, keys);
        const link0 = { checkpoint: c0, endorsements: await Promise.all(signers.map(e => endorse(build, e, c0, evidence(d0)))) };
        // A and B endorse c1 under the outgoing policy; the rotation anchors c0.
        const late = await Promise.all(signers.slice(0, 2).map(e => endorse(build, e, c1, evidence(d1, link0))));
        const schedule = repinned(old, c0);
        for (const e of signers) Object.assign(e, { trustSchedule: schedule });
        const [eE] = endorsersFor(world.mandate, schedule, [E]);
        // Old-policy signatures count for nothing under the new policy.
        expect(verifyConductCheckpointChain([link0, { checkpoint: c1, endorsements: late }], schedule)).toBe(false);
        const signed = await Promise.all([signers[0]!, signers[1]!, eE!].map(e => endorse(build, e, c1, evidence(d1, { checkpoint: c0, endorsements: [] }))));
        expect(verifyConductCheckpointChain([link0, { checkpoint: c1, endorsements: signed }], schedule)).toBe(true);
        expect(verifyConductCheckpointChain([link0, { checkpoint: c1, endorsements: [...late, signed[2]!] }], schedule)).toBe(false);
        // F1-control: another body at the claimed position is still refused, before signing.
        const relabelled = { ...c1, guardRunId: "endorse-replay-retry" };
        for (const e of signers.slice(0, 2)) {
          const before = e.signed;
          await expect(endorse(build, e, relabelled, { ...evidence(d1, { checkpoint: c0, endorsements: [] }), operatorSignature: operatorSignature(relabelled) }))
            .rejects.toThrow(/already endorsed another checkpoint at height 1/);
          expect(e.signed).toBe(before);
        }
      });
    }

    it("continues an anchored mandate under the new roster from exactly the anchored tip; a retired key and a wrong anchor are refused", async () => {
      const [o0, o1] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening, StepOpening];
      const zero = await genesisOf(o0);
      const one = await successorOf(zero.c, o0, o1);
      const schedule = rotation(anchorAt(zero.c));
      const current = endorsersFor(world.mandate, schedule, NEW);
      // The anchored tip is admitted by its root: its retired-roster endorsements are not consulted.
      const link1 = { checkpoint: one.c, endorsements: await Promise.all(current.slice(0, 2).map(e => endorse(build, e, one.c, evidence(one.d, { checkpoint: zero.c, endorsements: [] })))) };
      expect(verifyConductCheckpointChain([zero.link, link1], schedule)).toBe(true);
      // A retired endorser pinning the rotated schedule is off the current roster.
      const retired = endorsersFor(world.mandate, schedule)[2]!;
      await expect(endorse(build, retired, one.c, evidence(one.d, zero.link))).rejects.toThrow(/not on the checkpoint roster/);
      expect(retired.claims).toBe(0);
      // Another root at the anchored height, or the anchor one height up, admits nothing.
      const wrongRoot = endorsersFor(world.mandate, rotation({ [zero.c.mandateCommitment]: { height: 0n, root: "ab".repeat(32) } }), NEW);
      const wrongHeight = endorsersFor(world.mandate, rotation({ [zero.c.mandateCommitment]: { height: 1n, root: conductCheckpointRoot(zero.c) } }), NEW);
      for (const [e, refusal] of [[wrongRoot[0]!, /not the current epoch's anchor/], [wrongHeight[0]!, /anchors this mandate at or above/]] as const) {
        await expect(endorse(build, e, one.c, evidence(one.d, zero.link))).rejects.toThrow(refusal);
        expect(e.claims).toBe(0);
      }
    });
  });

  it("L2: reads the deploy transaction and the current state each with the ledger its own header names: a Ledger 8 deploy whose state is read after the Ledger 9 upgrade signs, an unknown tag is refused", async () => {
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const d = await deployReplay(genesisCheckpoint(atomsOf(o0), [rootOf(o0)]), "replay", 8);
    d.js(o0);
    const c = checkpointOf(d, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const asLedger9 = new L9.ContractState();
    asLedger9.data = new L9.ChargedState(L9.StateValue.decode(L8.ContractState.deserialize(d.contractState()).data.state.encode() as never));
    asLedger9.maintenanceAuthority = new L9.ContractMaintenanceAuthority([], 1, 0n);
    await expect(endorse(build, endorsers()[0]!, c, evidence(d, null, asLedger9.serialize()))).resolves.toMatchObject({ publicKey: keys[0]!.publicKey });
    const unknown = Buffer.from(d.contractState());
    unknown.write("midnight:contract-state[v99]", 0, "latin1");
    await refusedByAll(c, evidence(d, null, unknown), /header/, "unknown state tag");
    const unknownTx = Buffer.from(d.deployTransaction);
    unknownTx.write("midnight:transaction[v99]", 0, "latin1");
    await refusedByAll(c, { ...evidence(d), deployTransaction: unknownTx }, /header/, "unknown transaction tag");
  });
});

// A copy of `target` whose `name` answers `values` in turn, one per read, then the last for every later read.
function twoFaced<T extends object>(target: T, name: string, values: readonly unknown[]): T {
  let reads = 0;
  const copy = { ...target };
  Object.defineProperty(copy, name, { enumerable: true, configurable: true, get: () => values[Math.min(reads++, values.length - 1)] });
  return copy as T;
}

// A deep plain copy of `value` inside counting proxies: every property read is tallied by its path. Byte strings,
// functions and classes pass through.
function counted<T>(value: T, counts: Map<string, number>, path: string): T {
  if (typeof value !== "object" || value === null || value instanceof Uint8Array) return value;
  const plain = Array.isArray(value) ? [...value] : { ...value };
  return new Proxy(plain as object, {
    get(target, key, receiver) {
      const name = `${path}.${String(key)}`;
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return counted(Reflect.get(target, key, receiver), counts, name);
    },
  }) as T;
}
async function rereads(run: (wrap: <T>(value: T) => T) => unknown): Promise<string[]> {
  const counts = new Map<string, number>();
  let argument = 0;
  await run(value => counted(value, counts, `$${argument++}`));
  return [...counts].filter(([, n]) => n > 1).map(([name, n]) => `${name} x${n}`);
}
