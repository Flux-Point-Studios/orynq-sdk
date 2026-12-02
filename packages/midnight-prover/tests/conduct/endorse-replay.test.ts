import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointDigest, conductCheckpointRoot, conductVerifierKeysDigest, mandateCommitmentHex, verifyConductCheckpoint,
  verifyConductCheckpointChain, type ConductCheckpointLink, type ConductCheckpointV1, type ConductReplayCursor, type MandateV1,
} from "@fluxpointstudios/orynq-sdk-conduct";
import * as L8 from "@midnightntwrk/ledger-v8";
import * as L9 from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";
import {
  endorseReplayCheckpoint, replayCursor, replayDeployState, type ConductEndorser, type ReplayEndorsementEvidence, type ReplayLedger,
} from "../../src/conduct-replay.js";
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
const pinnedKeys = conductVerifierKeysDigest(REPLAY_FIXTURE_KEYS);
const LEDGERS = { 8: L8 as unknown as typeof L9, 9: L9 } as const;
const VERSIONS = [8, 9] as const;

const keys = [1, 2, 3].map(seed => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
});
const trust = { publicKeys: keys.map(k => k.publicKey), threshold: 2 };
// Roster endorsers with their own claim records, counting the claims they make.
const endorsers = () => keys.map(({ publicKey, privateKey }) => {
  const endorsed = new Map<string, string>();
  const e = {
    publicKey, verifierKeysDigest: pinnedKeys, endorsed, claims: 0,
    claim: (position: string, root: string) => {
      e.claims += 1;
      if (!endorsed.has(position)) endorsed.set(position, root);
      return endorsed.get(position)!;
    },
    sign: (digest: Uint8Array) => new Uint8Array(sign(null, digest, privateKey)),
  };
  return e satisfies ConductEndorser;
});

const checkpointOf = (d: ReplayDeployment, height: bigint, predecessorRoot: string, start: ConductReplayCursor): ConductCheckpointV1 => ({
  network: "undeployed", contractAddress: d.address, provider: "local", guardRunId: "endorse-replay", mandateCommitment: mandateCommitmentHex(world.mandate),
  height, predecessorRoot, start, end: replayCursor(d.ledger()), verifierKeysDigest: pinnedKeys, measurementDigest: "66".repeat(32),
});
const evidence = (d: ReplayDeployment, predecessor: ConductCheckpointLink | null = null, contractState = d.contractState()): ReplayEndorsementEvidence =>
  ({ mandate: world.mandate, ledger: d.ledgerVersion, deployTransaction: d.deployTransaction, contractState, predecessor });
const quorumOf = async (checkpoint: ConductCheckpointV1, d: ReplayDeployment, predecessor: ConductCheckpointLink | null = null): Promise<ConductCheckpointLink> =>
  ({ checkpoint, endorsements: await Promise.all(endorsers().slice(0, 2).map(e => endorseReplayCheckpoint(e, checkpoint, trust, build, evidence(d, predecessor)))) });

// Every roster endorser refuses `checkpoint` with `refusal`, each before claiming its position.
async function refusedByAll(checkpoint: ConductCheckpointV1, ev: ReplayEndorsementEvidence, refusal: RegExp, label = "") {
  for (const e of endorsers()) {
    await expect(endorseReplayCheckpoint(e, checkpoint, trust, build, ev), label).rejects.toThrow(refusal);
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
    expect(verifyConductCheckpointChain([link1, link2], trust)).toBe(true);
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
    await expect(endorseReplayCheckpoint(endorsers()[0]!, c0, trust, build, evidence(d))).resolves.toMatchObject({ publicKey: keys[0]!.publicKey });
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
    const outsider = { ...endorsers()[0]!, publicKey: createPublicKey(createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 9)]) })).export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
    await expect(endorseReplayCheckpoint(outsider, c1, trust, build, evidence(first))).rejects.toThrow(/roster/);
    const following = await quorumOf(c2, second, link1);
    expect(verifyConductCheckpoint(c2, trust, following.endorsements, c1)).toBe(true);
  });

  it("claims before it signs, never signs two roots at one height, and refuses a signer that returns no valid signature", async () => {
    const [o0] = (await runCase(cumulative, 0)).map(e => stepOpeningOf(e, world)) as [StepOpening];
    const genesis = genesisCheckpoint(atomsOf(o0), [rootOf(o0)]);
    const first = await deployReplay(genesis);
    first.js(o0);
    const c1 = checkpointOf(first, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR);
    const [a] = endorsers();
    await endorseReplayCheckpoint(a!, c1, trust, build, evidence(first));
    const redeployed = await deployReplay(genesis);
    redeployed.js(o0);
    await expect(endorseReplayCheckpoint(a!, checkpointOf(redeployed, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), trust, build, evidence(redeployed))).resolves.toBeDefined();
    // A second trace's approval, also from the genesis, at height 0.
    const [secondTrace] = await tracedPayments(world, [{ seq: 0n, at: 3n, amount: 5n, priorSpent: 0n }]) as [StepOpening];
    const fork = await deployReplay(genesisCheckpoint(atomsOf(secondTrace), [rootOf(secondTrace)]));
    fork.js(secondTrace);
    await expect(endorseReplayCheckpoint(a!, checkpointOf(fork, 0n, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR), trust, build, evidence(fork))).rejects.toThrow(/already endorsed another checkpoint/);
    let signed = 0;
    const unrecorded = { ...endorsers()[1]!, claim: async () => { throw new Error("disk full"); }, sign: async () => { signed += 1; return new Uint8Array(64); } };
    await expect(endorseReplayCheckpoint(unrecorded, c1, trust, build, evidence(first))).rejects.toThrow(/disk full/);
    expect(signed).toBe(0);
    await expect(endorseReplayCheckpoint({ ...endorsers()[1]!, sign: () => new Uint8Array(64) }, c1, trust, build, evidence(first))).rejects.toThrow(/signature/);
  });
});
